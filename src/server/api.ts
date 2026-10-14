import { Effect } from "effect";
import type {
  CompanyCommand,
  CompanyState,
  DashboardSnapshot,
  StaffSession,
} from "../shared/contracts";
import { readStaff, beginSignIn, finishSignIn, signOut } from "./auth";
import { BookingError, getAvailability } from "./booking";
import { handleIntegrationRequest, validateWebhookUrl } from "./integrations";
import {
  authenticateApiKey,
  executeCommand,
  readCompany,
  resetDemo,
  runtimeEnv,
} from "./repository";
import { hashCredential, randomToken, sameOrigin } from "./security";

const json = (body: unknown, status = 200) =>
  Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
function fail(status: number, code: string, message = code): never {
  throw new BookingError(status, code, message);
}
function admin(staff: StaffSession): void {
  if (staff.role !== "admin") fail(403, "admin_required", "Administrator access is required.");
}
function csrf(request: Request, staff: StaffSession): void {
  const app = staff.demo && import.meta.env.DEV ? new URL(request.url).origin : process.env.APP_URL;
  if (!sameOrigin(request, app)) fail(403, "invalid_origin", "Request origin is not allowed.");
}
async function body(request: Request): Promise<Record<string, unknown>> {
  if (!request.headers.get("content-type")?.startsWith("application/json"))
    fail(415, "json_required");
  const text = await request.text();
  if (text.length > 128_000) fail(413, "request_too_large");
  try {
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) fail(400, "invalid_input");
    return value as Record<string, unknown>;
  } catch {
    return fail(400, "invalid_json");
  }
}
function snapshot(state: CompanyState, staff: StaffSession): DashboardSnapshot {
  let outlookConfigured = false;
  try {
    const env = runtimeEnv();
    outlookConfigured = !!(
      env.MICROSOFT_CLIENT_ID &&
      env.MICROSOFT_CLIENT_SECRET &&
      env.MICROSOFT_REDIRECT_URI &&
      env.WORKOS_COOKIE_PASSWORD
    );
  } catch {
    /* Plain Vite has no calendar bindings. */
  }
  return {
    company: { id: state.id, name: state.name, timeZone: state.timeZone },
    staff,
    bookingTypes: state.bookingTypes,
    employees: state.employees,
    bookings: state.bookings,
    conflicts: state.conflicts,
    deliveries: state.deliveries.map(({ payload: _payload, ...delivery }) => delivery),
    apiCredentials: state.apiCredentials.map(({ hash: _hash, ...credential }) => credential),
    webhook: state.webhook ? { url: state.webhook.url, configured: true } : null,
    outlookConfigured,
  };
}
const staffCommands = new Set([
  "saveBookingType",
  "saveEmployee",
  "saveCompany",
  "createBooking",
  "cancelBooking",
  "rescheduleBooking",
  "reassignBooking",
  "resolveConflict",
  "saveWebhook",
  "revokeApiCredential",
  "retryDelivery",
]);
const adminCommands = new Set([
  "saveBookingType",
  "saveCompany",
  "saveWebhook",
  "revokeApiCredential",
  "retryDelivery",
]);

async function staffRequest(request: Request, staff: StaffSession): Promise<Response> {
  const url = new URL(request.url);
  if (request.method !== "GET") csrf(request, staff);
  if (url.pathname === "/api/staff/snapshot" && request.method === "GET")
    return json(snapshot(await readCompany(staff.organizationId), staff));
  if (url.pathname === "/api/staff/availability" && request.method === "GET") {
    const state = await readCompany(staff.organizationId);
    return json({
      slots: getAvailability(
        state,
        url.searchParams.get("bookingTypeId") ?? "",
        url.searchParams.get("from") ?? "",
        url.searchParams.get("to") ?? "",
        Date.now(),
      ),
    });
  }
  if (url.pathname === "/api/staff/demo/reset" && request.method === "POST") {
    if (!staff.demo) fail(403, "demo_only");
    await resetDemo();
    return json(snapshot(await readCompany(staff.organizationId), staff));
  }
  if (url.pathname === "/api/staff/credentials" && request.method === "POST") {
    admin(staff);
    const input = await body(request);
    if (typeof input.name !== "string" || !input.name.trim() || input.name.length > 100)
      fail(400, "invalid_name");
    const token = `dibs_${randomToken()}`;
    const state = await executeCommand(
      staff.organizationId,
      {
        type: "addApiCredential",
        credential: {
          id: crypto.randomUUID(),
          name: input.name.trim(),
          prefix: token.slice(0, 13),
          hash: hashCredential(token),
          createdAt: new Date().toISOString(),
          revokedAt: null,
        },
      },
      { actor: "staff", now: Date.now() },
    );
    return json({ token, snapshot: snapshot(state, staff) }, 201);
  }
  if (url.pathname === "/api/staff/commands" && request.method === "POST") {
    const input = await body(request);
    if (typeof input.type !== "string" || !staffCommands.has(input.type))
      fail(403, "command_forbidden");
    if (adminCommands.has(input.type)) admin(staff);
    if (input.type === "saveEmployee") {
      const e = input.employee as CompanyState["employees"][number] | undefined;
      if (!e || typeof e.id !== "string") fail(400, "invalid_employee");
      const current = (await readCompany(staff.organizationId)).employees.find(
        (existing) => existing.id === e.id,
      );
      if (
        staff.role !== "admin" &&
        (!current ||
          current.name !== e.name ||
          current.email !== e.email ||
          current.active !== e.active)
      )
        fail(
          403,
          "admin_required",
          "Only administrators can change employee identity or membership.",
        );
      // Calendar freshness and busy-time data can only come from the integration, never a form.
      e.calendar = current?.calendar ?? { status: "disconnected", lastSyncedAt: null, busy: [] };
    }
    if (input.type === "saveWebhook" && input.url) {
      if (typeof input.url !== "string") fail(400, "invalid_webhook");
      try {
        await validateWebhookUrl(input.url, process.env.WEBHOOK_ALLOWED_HOSTS ?? "");
      } catch {
        fail(400, "invalid_webhook", "Use an operator-approved HTTPS webhook host.");
      }
      if (!input.secret) {
        const state = await readCompany(staff.organizationId);
        if (!state.webhook) fail(400, "signing_secret_required");
        input.secret = state.webhook.secret;
      }
    }
    const state = await executeCommand(staff.organizationId, input as unknown as CompanyCommand, {
      actor: "staff",
      now: Date.now(),
    });
    return json(snapshot(state, staff));
  }
  return json({ error: "Endpoint not found", code: "not_found" }, 404);
}

async function memberRequest(request: Request): Promise<Response> {
  const token = request.headers
    .get("authorization")
    ?.match(/^Bearer (dibs_[A-Za-z0-9_-]{20,})$/)?.[1];
  if (!token) fail(401, "api_key_required");
  const companyId = await authenticateApiKey(token);
  if (!companyId) fail(401, "invalid_api_key");
  const state = await readCompany(companyId);
  const url = new URL(request.url);
  if (url.pathname === "/api/v1/booking-types" && request.method === "GET") {
    return json({
      bookingTypes: state.bookingTypes
        .filter((t) => t.active)
        .map(
          ({
            employeeIds: _employees,
            subjectTemplate: _subject,
            descriptionTemplate: _description,
            ...type
          }) => type,
        ),
    });
  }
  if (url.pathname === "/api/v1/availability" && request.method === "GET")
    return json({
      slots: getAvailability(
        state,
        url.searchParams.get("bookingTypeId") ?? "",
        url.searchParams.get("from") ?? "",
        url.searchParams.get("to") ?? "",
        Date.now(),
      ),
    });
  const memberId = request.headers.get("x-dibs-member-id");
  if (!memberId || memberId.length > 200) fail(400, "member_id_required");
  const publicBooking = (b: CompanyState["bookings"][number]) => {
    const { outlookEventId: _event, employeeId: _employee, ...value } = b;
    return value;
  };
  if (url.pathname === "/api/v1/bookings" && request.method === "GET")
    return json({
      bookings: state.bookings.filter((b) => b.memberId === memberId).map(publicBooking),
    });
  if (url.pathname === "/api/v1/bookings" && request.method === "POST") {
    const input = await body(request);
    const key = request.headers.get("idempotency-key");
    if (!key || key.length > 180) fail(400, "idempotency_key_required");
    const idempotencyKey = hashCredential(JSON.stringify([memberId, key]));
    const command = {
      type: "createBooking",
      bookingTypeId: input.bookingTypeId,
      start: input.start,
      answers: input.answers,
      ...(input.memberName ? { memberName: input.memberName } : {}),
      memberId,
      idempotencyKey,
    } as unknown as CompanyCommand;
    const updated = await executeCommand(companyId, command, { now: Date.now(), actor: "member" });
    const record = updated.idempotency[idempotencyKey];
    return json(
      { booking: publicBooking(updated.bookings.find((b) => b.id === record.bookingId)!) },
      201,
    );
  }
  const match = url.pathname.match(/^\/api\/v1\/bookings\/([^/]+)(?:\/(cancel|reschedule))?$/);
  if (match) {
    const bookingId = decodeURIComponent(match[1]);
    const booking = state.bookings.find((b) => b.id === bookingId && b.memberId === memberId);
    if (!booking) fail(404, "booking_not_found");
    if (!match[2] && request.method === "GET") return json({ booking: publicBooking(booking) });
    if (request.method === "POST" && match[2]) {
      const input = await body(request);
      const command: CompanyCommand =
        match[2] === "cancel"
          ? { type: "cancelBooking", bookingId }
          : { type: "rescheduleBooking", bookingId, start: input.start as string };
      const updated = await executeCommand(companyId, command, {
        actor: "member",
        now: Date.now(),
      });
      return json({ booking: publicBooking(updated.bookings.find((b) => b.id === bookingId)!) });
    }
  }
  return json({ error: "Endpoint not found", code: "not_found" }, 404);
}

async function handle(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/auth/login" && request.method === "GET") return beginSignIn(request);
  if (url.pathname === "/auth/callback" && request.method === "GET") return finishSignIn(request);
  if (url.pathname === "/auth/logout" && request.method === "POST") return signOut(request);
  if (url.pathname.startsWith("/api/v1/")) return memberRequest(request);
  if (url.pathname === "/api/outlook/notifications")
    return (await handleIntegrationRequest(request, null))!;
  const staff = await readStaff(request);
  if (!staff) fail(401, "sign_in_required", "Sign in to access your workspace.");
  if (url.pathname.startsWith("/api/outlook/")) {
    if (request.method !== "GET") csrf(request, staff);
    const response = await handleIntegrationRequest(request, staff);
    if (url.pathname === "/api/outlook/disconnect" && response?.ok)
      return json(snapshot(await readCompany(staff.organizationId), staff));
    return response ?? json({ error: "Endpoint not found" }, 404);
  }
  if (url.pathname.startsWith("/api/staff/")) return staffRequest(request, staff);
  return json({ error: "Endpoint not found", code: "not_found" }, 404);
}

export function serve(request: Request): Promise<Response> {
  return Effect.runPromise(Effect.tryPromise(() => handle(request))).catch((cause: unknown) => {
    // Effect wraps failures; unwrap only known errors and never expose external credentials or response bodies.
    const error = cause && typeof cause === "object" && "cause" in cause ? cause.cause : cause;
    if (error instanceof BookingError)
      return json({ error: error.message, code: error.code }, error.status);
    return json(
      { error: "Service unavailable. Try again shortly.", code: "service_unavailable" },
      503,
    );
  });
}
