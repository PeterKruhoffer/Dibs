import type { StaffSession } from "../shared/contracts";
import {
  constantTimeEqual,
  hashCredential,
  randomToken,
  sameOrigin,
  seal,
  unseal,
} from "./security";

// App sessions store identity only. Membership and roles are checked live on every request.
const SESSION_SECONDS = 8 * 60 * 60;
const FLOW_SECONDS = 30 * 60;
const API = "https://api.workos.com";
interface Config {
  apiKey: string;
  clientId: string;
  password: string;
  redirectUri: string;
  appUrl: string;
}
interface Session {
  userId: string;
  organizationId: string;
  membershipId: string;
  name: string;
  email: string;
  expiresAt: number;
}
interface Flow {
  state: string;
  verifier: string;
  expiresAt: number;
}
interface Membership {
  id: string;
  user_id: string;
  organization_id: string;
  status: string;
  role?: { slug: string };
  roles?: { slug: string }[];
}
interface Authentication {
  user: { id: string; email: string; first_name?: string; last_name?: string };
  organization_id?: string;
}

function demoEnabled(): boolean {
  return import.meta.env.DEV && process.env.DIBS_DEMO_MODE === "true";
}

function config(): Config | null {
  const {
    WORKOS_API_KEY: apiKey,
    WORKOS_CLIENT_ID: clientId,
    WORKOS_COOKIE_PASSWORD: password,
    WORKOS_REDIRECT_URI: redirectUri,
    APP_URL: appUrl,
  } = process.env;
  if (!apiKey || !clientId || !password || password.length < 32 || !redirectUri || !appUrl)
    return null;
  try {
    const app = new URL(appUrl);
    const redirect = new URL(redirectUri);
    if (
      app.origin !== redirect.origin ||
      app.username ||
      app.password ||
      redirect.username ||
      redirect.password ||
      redirect.search ||
      redirect.hash
    )
      return null;
    if (
      app.protocol !== "https:" &&
      !(
        import.meta.env.DEV &&
        app.protocol === "http:" &&
        ["localhost", "127.0.0.1"].includes(app.hostname)
      )
    )
      return null;
    return { apiKey, clientId, password, redirectUri, appUrl: app.origin };
  } catch {
    return null;
  }
}

export function authConfigured(): boolean {
  return config() !== null;
}

function cookieName(c: Config, purpose: "session" | "flow"): string {
  return `${c.appUrl.startsWith("https:") ? "__Host-" : ""}dibs-${purpose}`;
}
function cookie(c: Config, purpose: "session" | "flow", value: string, seconds: number): string {
  return `${cookieName(c, purpose)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${c.appUrl.startsWith("https:") ? "; Secure" : ""}`;
}
function readCookie<T>(request: Request, c: Config, purpose: "session" | "flow"): T | null {
  const matches = (request.headers.get("cookie") ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${cookieName(c, purpose)}=`));
  return matches.length === 1
    ? unseal<T>(matches[0].slice(cookieName(c, purpose).length + 1), c.password, purpose)
    : null;
}
function response(
  status: number,
  body: string,
  cookies: string[] = [],
  location?: string,
): Response {
  const headers = new Headers({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  for (const value of cookies) headers.append("Set-Cookie", value);
  if (location) headers.set("Location", location);
  return new Response(body || null, { status, headers });
}
async function workos<T>(c: Config, path: string, body?: Record<string, string>): Promise<T> {
  const result = await fetch(`${API}${path}`, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${c.apiKey}`, "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(10_000),
    redirect: "error",
  });
  if (!result.ok) throw new Error("WorkOS authentication unavailable");
  return (await result.json()) as T;
}
function staff(session: Session, membership: Membership): StaffSession | null {
  if (
    membership.status !== "active" ||
    membership.user_id !== session.userId ||
    membership.organization_id !== session.organizationId ||
    membership.id !== session.membershipId
  )
    return null;
  const roles = membership.roles ?? (membership.role ? [membership.role] : []);
  return {
    userId: session.userId,
    organizationId: session.organizationId,
    name: session.name,
    email: session.email,
    role: roles.some((role) => role.slug === "admin") ? "admin" : "staff",
    demo: false,
  };
}

export async function readStaff(request: Request): Promise<StaffSession | null> {
  if (demoEnabled())
    return {
      userId: "demo-admin",
      organizationId: "demo-acme",
      name: "Demo administrator",
      email: "admin@example.com",
      role: "admin",
      demo: true,
    };
  const c = config();
  if (!c) return null;
  const session = readCookie<Session>(request, c, "session");
  if (
    !session ||
    !Number.isFinite(session.expiresAt) ||
    session.expiresAt <= Date.now() ||
    session.expiresAt > Date.now() + SESSION_SECONDS * 1000 ||
    typeof session.membershipId !== "string"
  )
    return null;
  try {
    return staff(
      session,
      await workos<Membership>(
        c,
        `/user_management/organization_memberships/${encodeURIComponent(session.membershipId)}`,
      ),
    );
  } catch {
    return null;
  }
}

export async function beginSignIn(request: Request): Promise<Response> {
  if (demoEnabled()) return response(303, "", [], "/");
  const c = config();
  if (!c) return response(503, "Staff sign-in is not configured.");
  if (request.method !== "GET" || new URL(request.url).origin !== c.appUrl)
    return response(400, "Invalid sign-in origin or method.");
  const flow: Flow = {
    state: randomToken(),
    verifier: randomToken(),
    expiresAt: Date.now() + FLOW_SECONDS * 1000,
  };
  const url = new URL(`${API}/user_management/authorize`);
  url.search = new URLSearchParams({
    client_id: c.clientId,
    redirect_uri: c.redirectUri,
    response_type: "code",
    provider: "authkit",
    state: flow.state,
    code_challenge: Buffer.from(hashCredential(flow.verifier), "hex").toString("base64url"),
    code_challenge_method: "S256",
  }).toString();
  return response(
    303,
    "",
    [cookie(c, "flow", seal(flow, c.password, "flow"), FLOW_SECONDS)],
    url.href,
  );
}

export async function finishSignIn(request: Request): Promise<Response> {
  const c = config();
  if (!c) return response(503, "Staff sign-in is not configured.");
  const clear = [cookie(c, "flow", "", 0), cookie(c, "session", "", 0)];
  const flow = readCookie<Flow>(request, c, "flow");
  const url = new URL(request.url);
  const redirect = new URL(c.redirectUri);
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  if (
    request.method !== "GET" ||
    url.origin !== redirect.origin ||
    url.pathname !== redirect.pathname ||
    !flow ||
    typeof flow.state !== "string" ||
    typeof flow.verifier !== "string" ||
    !Number.isFinite(flow.expiresAt) ||
    flow.expiresAt <= Date.now() ||
    flow.expiresAt > Date.now() + FLOW_SECONDS * 1000 ||
    !state ||
    !code ||
    url.searchParams.has("error") ||
    !constantTimeEqual(state, flow.state)
  )
    return response(400, "Invalid or expired sign-in request.", clear);
  try {
    const auth = await workos<Authentication>(c, "/user_management/authenticate", {
      client_id: c.clientId,
      client_secret: c.apiKey,
      grant_type: "authorization_code",
      code,
      code_verifier: flow.verifier,
    });
    if (!auth.user?.id || !auth.user.email)
      return response(403, "Organization membership is required.", clear);
    const params = new URLSearchParams({ user_id: auth.user.id, limit: "100" });
    if (auth.organization_id) params.set("organization_id", auth.organization_id);
    const memberships = await workos<{
      data: Membership[];
      list_metadata?: { after?: string | null };
    }>(c, `/user_management/organization_memberships?${params}`);
    const active = memberships.data.filter(
      (m) =>
        m.status === "active" &&
        m.user_id === auth.user.id &&
        (!auth.organization_id || m.organization_id === auth.organization_id),
    );
    // Never pick the first organization. Hosted AuthKit selection is authoritative;
    // without a selected organization only an unambiguous single membership works.
    if (active.length !== 1 || (!auth.organization_id && memberships.list_metadata?.after))
      return response(403, "Sign in to a single organization through AuthKit.", clear);
    const member = active[0];
    const session: Session = {
      userId: auth.user.id,
      organizationId: member.organization_id,
      membershipId: member.id,
      email: auth.user.email,
      name:
        [auth.user.first_name, auth.user.last_name].filter(Boolean).join(" ") || auth.user.email,
      expiresAt: Date.now() + SESSION_SECONDS * 1000,
    };
    if (!staff(session, member))
      return response(403, "Organization membership is required.", clear);
    return response(
      303,
      "",
      [clear[0], cookie(c, "session", seal(session, c.password, "session"), SESSION_SECONDS)],
      c.appUrl,
    );
  } catch {
    return response(
      403,
      "Sign-in could not be completed. Try again or contact your administrator.",
      clear,
    );
  }
}

export async function signOut(request: Request): Promise<Response> {
  const c = config();
  if (request.method !== "POST" || !sameOrigin(request, c?.appUrl ?? process.env.APP_URL))
    return response(403, "Same-origin POST required.");
  return response(
    303,
    "",
    c ? [cookie(c, "session", "", 0), cookie(c, "flow", "", 0)] : [],
    c?.appUrl ?? "/",
  );
}
