import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import {
  applyCommand,
  createCompany,
  createDemoCompany,
  getAvailability,
} from "../src/server/booking";
import { hashCredential } from "../src/server/security";
import type {
  CompanyCommand,
  CompanyState,
  CommandContext,
  StaffSession,
} from "../src/shared/contracts";

const auth = vi.hoisted(() => ({ session: null as StaffSession | null }));
vi.mock("../src/server/auth", () => ({
  readStaff: async () => auth.session,
  beginSignIn: async () => new Response(null, { status: 303 }),
  finishSignIn: async () => new Response(null, { status: 303 }),
  signOut: async () => new Response(null, { status: 303 }),
}));
const stores = vi.hoisted(() => new Map<string, CompanyState>());
vi.mock("../src/server/repository", () => ({
  readCompany: async (id: string) => structuredClone(stores.get(id)),
  executeCommand: async (id: string, command: CompanyCommand, context: CommandContext) => {
    const state = applyCommand(stores.get(id)!, command, context);
    stores.set(id, state);
    return structuredClone(state);
  },
  authenticateApiKey: async (token: string) => {
    const hash = hashCredential(token);
    return (
      [...stores.values()].find((s) =>
        s.apiCredentials.some((k) => k.hash === hash && !k.revokedAt),
      )?.id ?? null
    );
  },
  resetDemo: async () => undefined,
  runtimeEnv: () => ({ COMPANIES: {}, REGISTRY: {}, WEBHOOK_ALLOWED_HOSTS: "hooks.acme.example" }),
}));
import { serve } from "../src/server/api";

const token = "dibs_test_credential_with_enough_entropy_for_fixture";
const staff: StaffSession = {
  userId: "user",
  organizationId: "demo-acme",
  name: "Acme staff",
  email: "staff@acme.example",
  role: "admin",
  demo: false,
};
const now = Date.parse("2026-10-14T08:00:00Z");
function request(path: string, input?: unknown, headers: Record<string, string> = {}) {
  return serve(
    new Request(`https://dibs.example${path}`, {
      method: input === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", origin: "https://dibs.example", ...headers },
      ...(input === undefined ? {} : { body: JSON.stringify(input) }),
    }),
  );
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  vi.stubEnv("APP_URL", "https://dibs.example");
  vi.stubEnv("WEBHOOK_ALLOWED_HOSTS", "hooks.acme.example");
  auth.session = staff;
  stores.clear();
  const state = createDemoCompany(now);
  state.apiCredentials.push({
    id: "key",
    name: "Acme",
    prefix: "dibs_test",
    hash: hashCredential(token),
    createdAt: new Date(now).toISOString(),
    revokedAt: null,
  });
  state.webhook = { url: "https://hooks.acme.example", secret: "private-signing-value" };
  stores.set(state.id, state);
  stores.set("other-company", createCompany("other-company"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

test("staff authorization, CSRF, system commands and secrets stay behind their boundaries", async () => {
  auth.session = null;
  expect((await request("/api/staff/snapshot")).status).toBe(401);
  auth.session = { ...staff, role: "staff" };
  expect((await request("/api/staff/credentials", { name: "No" })).status).toBe(403);
  expect(
    (
      await request("/api/staff/commands", {
        type: "calendarRefresh",
        employeeId: "alex",
        busy: [],
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await request(
        "/api/staff/commands",
        { type: "saveCompany", name: "Intruder", timeZone: "UTC" },
        { origin: "https://evil.example" },
      )
    ).status,
  ).toBe(403);
  const response = await request("/api/staff/snapshot");
  const text = await response.text();
  expect(text).not.toContain(hashCredential(token));
  expect(text).not.toContain("private-signing-value");
  expect(response.headers.get("cache-control")).toBe("no-store");
  auth.session = { ...staff, organizationId: "other-company" };
  expect((await (await request("/api/staff/snapshot")).json()).bookings).toEqual([]);
});

test("member API binds tenant/member identity, handles repeated requests and revocation", async () => {
  const headers = {
    authorization: `Bearer ${token}`,
    "x-dibs-member-id": "member-a",
    "idempotency-key": "create-request",
  };
  const state = stores.get("demo-acme")!;
  const type = state.bookingTypes[0];
  const slot = getAvailability(
    state,
    type.id,
    "2026-10-20T00:00:00Z",
    "2026-10-21T00:00:00Z",
    now,
  )[0];
  const answers = Object.fromEntries(
    type.fields.map((f) => [f.key, f.type === "select" ? f.options![0] : "Acme reference"]),
  );
  const input = {
    bookingTypeId: type.id,
    start: slot.start,
    answers,
    memberId: "spoofed",
    employeeId: "chosen",
  };
  const created = await request("/api/v1/bookings", input, headers);
  expect(created.status).toBe(201);
  const result = await created.json();
  expect(result.booking.memberId).toBe("member-a");
  expect(result.booking).not.toHaveProperty("employeeId");
  const repeated = await (await request("/api/v1/bookings", input, headers)).json();
  expect(repeated.booking.id).toBe(result.booking.id);
  expect(
    (await request("/api/v1/bookings", { ...input, start: "2026-10-20T12:00:00Z" }, headers))
      .status,
  ).toBe(409);
  expect(
    (
      await request(`/api/v1/bookings/${result.booking.id}`, undefined, {
        ...headers,
        "x-dibs-member-id": "member-b",
      })
    ).status,
  ).toBe(404);
  const cancelled = await request(`/api/v1/bookings/${result.booking.id}/cancel`, {}, headers);
  expect((await cancelled.json()).booking.status).toBe("cancelled");
  auth.session = staff;
  expect(
    (await request("/api/staff/commands", { type: "revokeApiCredential", credentialId: "key" }))
      .status,
  ).toBe(200);
  expect((await request("/api/v1/bookings", undefined, headers)).status).toBe(401);
});
