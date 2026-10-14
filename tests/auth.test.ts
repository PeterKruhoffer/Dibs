import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { authConfigured, beginSignIn, finishSignIn, readStaff, signOut } from "../src/server/auth";
import { seal, unseal } from "../src/server/security";

const origin = "https://dibs.example";
const member = {
  id: "om_1",
  user_id: "user_1",
  organization_id: "org_1",
  status: "active",
  role: { slug: "admin" },
};
const http = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubEnv("DEV", false);
  vi.stubEnv("DIBS_DEMO_MODE", "false");
  vi.stubEnv("WORKOS_API_KEY", "test-key");
  vi.stubEnv("WORKOS_CLIENT_ID", "client_test");
  vi.stubEnv("WORKOS_COOKIE_PASSWORD", "test-password-with-at-least-32-characters");
  vi.stubEnv("WORKOS_REDIRECT_URI", `${origin}/callback`);
  vi.stubEnv("APP_URL", origin);
  vi.stubGlobal("fetch", http);
  http.mockReset();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function callback(stateOverride?: string): Promise<Response> {
  const start = await beginSignIn(new Request(`${origin}/login?organization_id=evil`));
  const authorization = new URL(start.headers.get("location")!);
  expect(authorization.searchParams.get("code_challenge_method")).toBe("S256");
  expect(authorization.searchParams.has("organization_id")).toBe(false);
  return finishSignIn(
    new Request(
      `${origin}/callback?code=test-code&state=${stateOverride ?? authorization.searchParams.get("state")}&organization_id=evil`,
      { headers: { cookie: start.headers.getSetCookie()[0].split(";")[0] } },
    ),
  );
}
function successfulAuthentication(members = [member], organization: string | undefined = "org_1") {
  http.mockResolvedValueOnce(
    Response.json({
      user: { id: "user_1", email: "admin@example.com", first_name: "Staff" },
      organization_id: organization,
      access_token: "confidential",
      refresh_token: "confidential",
    }),
  );
  http.mockResolvedValueOnce(Response.json({ data: members }));
}
test("configuration and production demo fail closed", async () => {
  vi.stubEnv("DIBS_DEMO_MODE", "true");
  vi.stubEnv("WORKOS_API_KEY", "");
  expect(authConfigured()).toBe(false);
  expect(await readStaff(new Request(origin))).toBeNull();
  expect((await beginSignIn(new Request(origin))).status).toBe(503);
});
test("demo requires development and explicit opt-in", async () => {
  vi.stubEnv("DEV", true);
  expect(await readStaff(new Request(origin))).toBeNull();
  vi.stubEnv("DIBS_DEMO_MODE", "true");
  expect(await readStaff(new Request(origin))).toMatchObject({
    role: "admin",
    organizationId: "demo-acme",
    demo: true,
  });
});
test("unsigned and tampered cookies never authenticate", async () => {
  expect(
    await readStaff(
      new Request(origin, { headers: { cookie: '__Host-dibs-session={"role":"admin"}' } }),
    ),
  ).toBeNull();
  successfulAuthentication();
  const result = await callback();
  const session = result.headers
    .getSetCookie()
    .find((c) => c.startsWith("__Host-dibs-session="))!
    .split(";")[0];
  expect(
    await readStaff(
      new Request(origin, { headers: { cookie: `${session.slice(0, -8)}AAAAAAAA` } }),
    ),
  ).toBeNull();
  expect(http).toHaveBeenCalledTimes(2);
});
test("state mismatch stops before any external request", async () => {
  expect((await callback("wrong-state")).status).toBe(400);
  expect(http).not.toHaveBeenCalled();
});
test("trusted membership determines organization and live role; removal denies access", async () => {
  successfulAuthentication();
  const result = await callback();
  expect(result.status).toBe(303);
  const rawCookie = result.headers
    .getSetCookie()
    .find((c) => c.startsWith("__Host-dibs-session="))!;
  expect(rawCookie).toContain("HttpOnly; SameSite=Lax; Max-Age=28800; Secure");
  expect(rawCookie).not.toContain("confidential");
  const payload = unseal<Record<string, unknown>>(
    rawCookie.split(";")[0].split("=")[1],
    process.env.WORKOS_COOKIE_PASSWORD!,
    "session",
  );
  expect(Object.keys(payload!).sort()).toEqual(
    ["userId", "organizationId", "membershipId", "email", "name", "expiresAt"].sort(),
  );
  const request = new Request(origin, { headers: { cookie: rawCookie.split(";")[0] } });
  http.mockResolvedValueOnce(Response.json({ ...member, role: { slug: "member" } }));
  expect(await readStaff(request)).toMatchObject({
    organizationId: "org_1",
    role: "staff",
    demo: false,
  });
  http.mockResolvedValueOnce(Response.json({ ...member, status: "inactive" }));
  expect(await readStaff(request)).toBeNull();
  http.mockResolvedValueOnce(Response.json({ ...member, organization_id: "evil" }));
  expect(await readStaff(request)).toBeNull();
});
test("expired sessions and WorkOS failures deny access", async () => {
  const issuedAt = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(issuedAt);
  successfulAuthentication();
  const result = await callback();
  const cookie = result.headers
    .getSetCookie()
    .find((c) => c.startsWith("__Host-dibs-session="))!
    .split(";")[0];
  const request = new Request(origin, { headers: { cookie } });
  http.mockRejectedValueOnce(new Error("upstream unavailable"));
  expect(await readStaff(request)).toBeNull();
  clock.mockReturnValue(issuedAt + 8 * 60 * 60 * 1000 - 1);
  try {
    http.mockResolvedValueOnce(Response.json(member));
    expect(await readStaff(request)).toMatchObject({ role: "admin" });
    clock.mockReturnValue(issuedAt + 8 * 60 * 60 * 1000);
    expect(await readStaff(request)).toBeNull();
    expect(http).toHaveBeenCalledTimes(4);
  } finally {
    clock.mockRestore();
  }
});
test.each([
  { members: [] },
  { members: [{ ...member, status: "pending" }] },
  { members: [{ ...member, user_id: "other-user" }] },
  { members: [{ ...member, organization_id: "other-org" }] },
])("no staff session for invalid membership %j", async ({ members }) => {
  successfulAuthentication(members);
  expect((await callback()).status).toBe(403);
});
test("ambiguous organizations require selection rather than choosing the first", async () => {
  http.mockResolvedValueOnce(Response.json({ user: { id: "user_1", email: "staff@example.com" } }));
  http.mockResolvedValueOnce(
    Response.json({ data: [member, { ...member, id: "om_2", organization_id: "org_2" }] }),
  );
  expect((await callback()).status).toBe(403);
});
test("logout requires same-origin POST and clears both cookies", async () => {
  expect((await signOut(new Request(origin))).status).toBe(403);
  expect((await signOut(new Request(origin, { method: "POST" }))).status).toBe(403);
  expect(
    (
      await signOut(
        new Request(origin, { method: "POST", headers: { origin: "https://evil.example" } }),
      )
    ).status,
  ).toBe(403);
  const result = await signOut(new Request(origin, { method: "POST", headers: { origin } }));
  expect(result.status).toBe(303);
  expect(result.headers.getSetCookie()).toHaveLength(2);
  expect(result.headers.getSetCookie().every((c) => c.includes("Max-Age=0"))).toBe(true);
});

test("sealed cookies cannot be replayed for another purpose or password", () => {
  const password = process.env.WORKOS_COOKIE_PASSWORD!;
  const value = seal({ state: "state", expiresAt: Date.now() + 1000 }, password, "flow");
  expect(unseal(value, password, "flow")).toMatchObject({ state: "state" });
  expect(unseal(value, password, "session")).toBeNull();
  expect(unseal(value, `${password}different`, "flow")).toBeNull();
});

test("OAuth consent can take longer than five minutes, but flow expires at thirty", async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const start = await beginSignIn(new Request(`${origin}/auth/login`));
  const state = new URL(start.headers.get("location")!).searchParams.get("state");
  const request = new Request(`${origin}/callback?code=test-code&state=${state}`, {
    headers: { cookie: start.headers.getSetCookie()[0].split(";")[0] },
  });
  clock.mockReturnValue(now + 15 * 60 * 1000);
  successfulAuthentication();
  expect((await finishSignIn(request)).status).toBe(303);
  clock.mockReturnValue(now + 30 * 60 * 1000);
  expect((await finishSignIn(request)).status).toBe(400);
  expect(http).toHaveBeenCalledTimes(2);
});

test("login and callback use the configured origin and callback path", async () => {
  expect((await beginSignIn(new Request("https://evil.example/auth/login"))).status).toBe(400);
  const start = await beginSignIn(new Request(`${origin}/auth/login`));
  const state = new URL(start.headers.get("location")!).searchParams.get("state");
  for (const url of ["https://evil.example/callback", `${origin}/wrong-path`]) {
    expect(
      (
        await finishSignIn(
          new Request(`${url}?code=code&state=${state}`, {
            headers: { cookie: start.headers.getSetCookie()[0].split(";")[0] },
          }),
        )
      ).status,
    ).toBe(400);
  }
  expect(http).not.toHaveBeenCalled();
  vi.stubEnv("WORKOS_REDIRECT_URI", "https://evil.example/callback");
  expect(authConfigured()).toBe(false);
});
