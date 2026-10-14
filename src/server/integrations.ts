import { isIP } from "node:net";
import type { CalendarConnection, CompanyState, Delivery, StaffSession } from "../shared/contracts";
import { executeCommand, readCompany, runtimeEnv } from "./repository";
import { constantTimeEqual, sameOrigin } from "./security";

const graph = "https://graph.microsoft.com/v1.0";
export async function signPayload(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return Array.from(
    new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body))),
    (v) => v.toString(16).padStart(2, "0"),
  ).join("");
}
function publicAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b] = address.split(".").map(Number);
    return (
      a !== 0 &&
      a !== 10 &&
      a !== 127 &&
      a !== 169 &&
      a < 224 &&
      !(a === 172 && b >= 16 && b <= 31) &&
      !(a === 192 && b === 168) &&
      !(a === 100 && b >= 64 && b <= 127) &&
      !(a === 198 && (b === 18 || b === 19))
    );
  }
  // Only global unicast IPv6. Reject mapped IPv4 and local/reserved ranges.
  return /^[23][0-9a-f]{3}:/i.test(address) && !address.toLowerCase().startsWith("2001:db8:");
}
export async function validateWebhookUrl(
  value: string,
  allowedHosts = runtimeEnv().WEBHOOK_ALLOWED_HOSTS ?? "",
): Promise<URL> {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443"))
    throw new Error("Webhook must be a public HTTPS URL");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && !publicAddress(host))
    throw new Error("Private webhook destinations are forbidden");
  if (
    !allowedHosts
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .includes(host.toLowerCase())
  )
    throw new Error("Webhook host must be operator-approved in WEBHOOK_ALLOWED_HOSTS");
  return url;
}
export async function deliverWebhook(
  state: CompanyState,
  delivery: Delivery,
  fetcher: typeof fetch = fetch,
  allowedHosts?: string,
): Promise<void> {
  if (!state.webhook) return;
  const url = await validateWebhookUrl(state.webhook.url, allowedHosts);
  const body = JSON.stringify({
    version: 1,
    id: delivery.id,
    type: delivery.event,
    companyId: state.id,
    createdAt: delivery.createdAt,
    booking: delivery.payload,
  });
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const signature = await signPayload(state.webhook.secret, `${timestamp}.${body}`);
  const response = await fetcher(url, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    headers: {
      "content-type": "application/json",
      "x-dibs-event-id": delivery.id,
      "x-dibs-timestamp": timestamp,
      "x-dibs-signature": `v1=${signature}`,
    },
    body,
  });
  if (!response.ok) throw new Error(`Webhook HTTP ${response.status}`);
}
export function retryDelay(attempt: number): number {
  return Math.min(3600000, 1000 * 2 ** Math.min(attempt, 12));
}

async function accessToken(state: CompanyState, connection: CalendarConnection): Promise<string> {
  if (connection.expiresAt > Date.now() + 60000) return connection.accessToken;
  const tokens = await exchange({
    grant_type: "refresh_token",
    refresh_token: connection.refreshToken,
  });
  const updated = {
    ...connection,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token ?? connection.refreshToken,
    expiresAt: Date.now() + tokens.expires_in * 1000,
  };
  await executeCommand(
    state.id,
    { type: "connectCalendar", connection: updated },
    { now: Date.now(), actor: "system" },
  );
  return updated.accessToken;
}
async function exchange(
  fields: Record<string, string>,
): Promise<{ access_token: string; refresh_token?: string; expires_in: number }> {
  const env = runtimeEnv();
  if (!env.MICROSOFT_CLIENT_ID || !env.MICROSOFT_CLIENT_SECRET || !env.MICROSOFT_REDIRECT_URI)
    throw new Error("Outlook is not configured");
  const response = await fetch("https://login.microsoftonline.com/common/oauth2/v2.0/token", {
    method: "POST",
    body: new URLSearchParams({
      client_id: env.MICROSOFT_CLIENT_ID,
      client_secret: env.MICROSOFT_CLIENT_SECRET,
      redirect_uri: env.MICROSOFT_REDIRECT_URI,
      ...fields,
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok)
    throw new Error(
      response.status === 400
        ? "Outlook authorization revoked. Reconnect calendar."
        : `OAuth HTTP ${response.status}`,
    );
  return response.json();
}
async function graphRequest(
  token: string,
  path: string,
  method = "GET",
  body?: unknown,
): Promise<Response> {
  const response = await fetch(`${graph}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      prefer: 'IdType="ImmutableId", outlook.timezone="UTC"',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(15000),
    redirect: "error",
  });
  if (!response.ok && !(method === "DELETE" && response.status === 404))
    throw new Error(
      response.status === 401
        ? "Outlook authorization revoked. Reconnect calendar."
        : `Graph HTTP ${response.status}`,
    );
  return response;
}
export interface EventMapping {
  employeeId: string;
  eventId: string;
}
export async function deliverCalendar(
  state: CompanyState,
  delivery: Delivery,
  mapping?: EventMapping,
): Promise<string | undefined> {
  const booking = delivery.payload;
  if (booking.status === "cancelled" && mapping?.employeeId !== booking.employeeId)
    return undefined;
  const connection = state.calendarConnections.find((c) => c.employeeId === booking.employeeId);
  if (!connection) throw new Error("Reconnect employee calendar before delivery");
  const token = await accessToken(state, connection);
  const base = `/users/${encodeURIComponent(connection.microsoftUserId)}/events`;
  let eventId = mapping?.eventId;
  if (mapping && mapping.employeeId !== booking.employeeId) {
    const old = state.calendarConnections.find((c) => c.employeeId === mapping.employeeId);
    if (!old) throw new Error("Reconnect previous employee calendar to remove old event safely");
    await graphRequest(
      await accessToken(state, old),
      `/users/${encodeURIComponent(old.microsoftUserId)}/events/${encodeURIComponent(mapping.eventId)}`,
      "DELETE",
    );
    eventId = undefined;
  }
  if (booking.status === "cancelled") {
    if (eventId) await graphRequest(token, `${base}/${encodeURIComponent(eventId)}`, "DELETE");
    return undefined;
  }
  const type = state.bookingTypes.find((t) => t.id === booking.bookingTypeId);
  const render = (template: string) =>
    template.replace(/\{\{\s*([\w]+)\s*\}\}/g, (_, key: string) =>
      key === "memberName"
        ? (booking.memberName ?? "")
        : key === "bookingType"
          ? (type?.name ?? "Appointment")
          : (booking.answers[key] ?? ""),
    );
  const body = {
    subject: render(type?.subjectTemplate ?? "Appointment"),
    body: {
      contentType: "text",
      content: `${render(type?.descriptionTemplate ?? "")}\n${runtimeEnv().APP_URL ?? ""}/?booking=${encodeURIComponent(booking.id)}`,
    },
    start: { dateTime: booking.start, timeZone: "UTC" },
    end: { dateTime: booking.end, timeZone: "UTC" },
    ...(eventId
      ? {}
      : {
          transactionId: `${state.id}:${booking.id}:${booking.employeeId}:${delivery.bookingVersion}`,
        }),
    sensitivity: "private",
    isReminderOn: false,
  };
  const response = await graphRequest(
    token,
    eventId ? `${base}/${encodeURIComponent(eventId)}` : base,
    eventId ? "PATCH" : "POST",
    body,
  );
  return ((await response.json()) as { id: string }).id;
}
export async function refreshCalendars(state: CompanyState): Promise<void> {
  for (let connection of state.calendarConnections) {
    try {
      const token = await accessToken(state, connection);
      connection =
        (await readCompany(state.id)).calendarConnections.find(
          (c) => c.employeeId === connection.employeeId,
        ) ?? connection;
      if (
        runtimeEnv().APP_URL &&
        (!connection.subscriptionExpiresAt ||
          Date.parse(connection.subscriptionExpiresAt) < Date.now() + 86400000)
      ) {
        const clientState = connection.clientState ?? crypto.randomUUID();
        const createSubscription = () =>
          graphRequest(token, "/subscriptions", "POST", {
            changeType: "created,updated,deleted",
            notificationUrl: `${runtimeEnv().APP_URL}/api/outlook/notifications`,
            resource: `/users/${connection.microsoftUserId}/events`,
            expirationDateTime: new Date(Date.now() + 2 * 86400000).toISOString(),
            clientState,
          });
        if (
          connection.subscriptionExpiresAt &&
          Date.parse(connection.subscriptionExpiresAt) <= Date.now()
        )
          connection = { ...connection, subscriptionId: undefined };
        const subscription = await graphRequest(
          token,
          connection.subscriptionId
            ? `/subscriptions/${encodeURIComponent(connection.subscriptionId)}`
            : "/subscriptions",
          connection.subscriptionId ? "PATCH" : "POST",
          connection.subscriptionId
            ? { expirationDateTime: new Date(Date.now() + 2 * 86400000).toISOString() }
            : {
                changeType: "created,updated,deleted",
                notificationUrl: `${runtimeEnv().APP_URL}/api/outlook/notifications`,
                resource: `/users/${connection.microsoftUserId}/events`,
                expirationDateTime: new Date(Date.now() + 2 * 86400000).toISOString(),
                clientState,
              },
        ).catch((error: unknown) => {
          if (error instanceof Error && error.message === "Graph HTTP 404")
            return createSubscription();
          throw error;
        });
        const result = (await subscription.json()) as { id: string; expirationDateTime: string };
        await executeCommand(
          state.id,
          {
            type: "connectCalendar",
            connection: {
              ...connection,
              clientState,
              subscriptionId: result.id,
              subscriptionExpiresAt: result.expirationDateTime,
            },
          },
          { now: Date.now(), actor: "system" },
        );
      }
      state = await readCompany(state.id);
      const employee = state.employees.find((e) => e.id === connection.employeeId);
      if (
        employee?.calendar.lastSyncedAt &&
        Date.now() - Date.parse(employee.calendar.lastSyncedAt) < 5 * 60000
      )
        continue;
      const start = new Date(Date.now() - 86400000).toISOString();
      const end = new Date(Date.now() + 366 * 86400000).toISOString();
      let path = `/users/${encodeURIComponent(connection.microsoftUserId)}/calendarView?startDateTime=${start}&endDateTime=${end}&$top=1000`;
      const busy: { id: string; start: string; end: string; bookingId?: string }[] = [];
      do {
        const response = await graphRequest(token, path);
        const page = (await response.json()) as {
          value: {
            id: string;
            isCancelled?: boolean;
            showAs?: string;
            start: { dateTime: string };
            end: { dateTime: string };
          }[];
          "@odata.nextLink"?: string;
        };
        for (const event of page.value) {
          const booking = state.bookings.find((b) => b.outlookEventId === event.id);
          if (event.isCancelled || (event.showAs === "free" && !booking)) continue;
          busy.push({
            id: event.id,
            start: /(?:Z|[+-]\d{2}:\d{2})$/.test(event.start.dateTime)
              ? event.start.dateTime
              : `${event.start.dateTime}Z`,
            end: /(?:Z|[+-]\d{2}:\d{2})$/.test(event.end.dateTime)
              ? event.end.dateTime
              : `${event.end.dateTime}Z`,
            bookingId: booking?.id,
          });
        }
        const next = page["@odata.nextLink"];
        if (next && !next.startsWith(`${graph}/`)) throw new Error("Invalid Graph pagination URL");
        path = next ? next.slice(graph.length) : "";
      } while (path);
      if ((await readCompany(state.id)).revision !== state.revision) continue;
      await executeCommand(
        state.id,
        { type: "calendarRefresh", employeeId: connection.employeeId, busy },
        { now: Date.now(), actor: "system" },
      );
      for (const booking of state.bookings.filter(
        (b) =>
          b.employeeId === connection.employeeId &&
          b.outlookEventId &&
          b.status === "confirmed" &&
          b.syncStatus === "synced",
      )) {
        const event = busy.find((b) => b.id === booking.outlookEventId);
        if (
          Date.parse(booking.start) < Date.parse(start) ||
          Date.parse(booking.end) > Date.parse(end)
        )
          continue;
        if (
          !event ||
          Date.parse(event.start) !== Date.parse(booking.start) ||
          Date.parse(event.end) !== Date.parse(booking.end)
        ) {
          const latest = (await readCompany(state.id)).bookings.find((b) => b.id === booking.id);
          if (latest?.version !== booking.version || latest.syncStatus !== "synced") continue;
          await executeCommand(
            state.id,
            {
              type: "calendarChange",
              bookingId: booking.id,
              expectedVersion: booking.version,
              cancelled: !event,
              start: event?.start,
              end: event?.end,
            },
            { now: Date.now(), actor: "system" },
          );
        }
      }
    } catch {
      const latest = await readCompany(state.id);
      const employee = latest.employees.find((e) => e.id === connection.employeeId);
      if (employee)
        await executeCommand(
          state.id,
          { type: "calendarError", employeeId: employee.id },
          { now: Date.now(), actor: "system" },
        );
    }
  }
}
export async function handleIntegrationRequest(
  request: Request,
  staff: StaffSession | null,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/api/outlook/")) return null;
  if (url.pathname === "/api/outlook/notifications") {
    const validation = url.searchParams.get("validationToken");
    if (validation && request.method === "POST")
      return new Response(validation, { headers: { "content-type": "text/plain" } });
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
    const notifications = (await request.json()) as {
      value?: { subscriptionId: string; clientState: string; resource: string }[];
    };
    if (!Array.isArray(notifications.value) || notifications.value.length > 100)
      return new Response("Invalid notifications", { status: 400 });
    const companies = await runtimeEnv()
      .REGISTRY.prepare("SELECT id FROM companies")
      .all<{ id: string }>();
    for (const notification of notifications.value) {
      let matched = false;
      for (const company of companies.results) {
        const state = await readCompany(company.id);
        const connection = state.calendarConnections.find(
          (c) =>
            c.subscriptionId === notification.subscriptionId &&
            typeof notification.clientState === "string" &&
            constantTimeEqual(c.clientState ?? "", notification.clientState) &&
            !!c.clientState &&
            typeof notification.resource === "string" &&
            notification.resource
              .toLowerCase()
              .startsWith(`users/${c.microsoftUserId}/events`.toLowerCase()),
        );
        if (!connection) continue;
        matched = true;
        // Persist a stale marker then enqueue transport. DO alarm also recovers missed notifications.
        await executeCommand(
          state.id,
          { type: "invalidateCalendar", employeeId: connection.employeeId },
          { now: Date.now(), actor: "system" },
        );
        try {
          await runtimeEnv().DELIVERIES?.send({ companyId: state.id });
        } catch {
          /* Alarm polls. */
        }
        break;
      }
      if (!matched) return new Response("Unbound subscription", { status: 403 });
    }
    return new Response(null, { status: 202 });
  }
  if (!staff || staff.demo) return new Response("Unauthorized", { status: 403 });
  const canConnect = async (id: string | null) => {
    const employee = (await readCompany(staff.organizationId)).employees.find((e) => e.id === id);
    return employee &&
      (staff.role === "admin" || employee.email.toLowerCase() === staff.email.toLowerCase())
      ? employee
      : null;
  };
  if (url.pathname === "/api/outlook/disconnect" && request.method === "POST") {
    if (!sameOrigin(request, runtimeEnv().APP_URL))
      return new Response("Invalid origin", { status: 403 });
    const { employeeId } = (await request.json()) as { employeeId: string };
    if (!(await canConnect(employeeId))) return new Response("Forbidden", { status: 403 });
    await executeCommand(
      staff.organizationId,
      { type: "disconnectCalendar", employeeId },
      { now: Date.now(), actor: "staff" },
    );
    return Response.json({ ok: true });
  }
  const env = runtimeEnv();
  if (!env.WORKOS_COOKIE_PASSWORD || !env.MICROSOFT_CLIENT_ID || !env.MICROSOFT_REDIRECT_URI)
    return new Response("Outlook not configured", { status: 503 });
  if (url.pathname === "/api/outlook/connect" && request.method === "GET") {
    const employeeId = url.searchParams.get("employeeId");
    if (!(await canConnect(employeeId))) return new Response("Forbidden", { status: 403 });
    const payload = btoa(
      JSON.stringify({
        organizationId: staff.organizationId,
        userId: staff.userId,
        employeeId,
        expires: Date.now() + 600000,
        nonce: crypto.randomUUID(),
      }),
    );
    const state = `${payload}.${await signPayload(env.WORKOS_COOKIE_PASSWORD, payload)}`;
    const target = new URL("https://login.microsoftonline.com/common/oauth2/v2.0/authorize");
    target.search = new URLSearchParams({
      client_id: env.MICROSOFT_CLIENT_ID,
      redirect_uri: env.MICROSOFT_REDIRECT_URI,
      response_type: "code",
      scope: "openid offline_access User.Read Calendars.ReadWrite",
      state,
    }).toString();
    return new Response(null, {
      status: 302,
      headers: {
        location: target.href,
        "set-cookie": `dibs_oauth=${state}; HttpOnly; Secure; SameSite=Lax; Path=/api/outlook; Max-Age=600`,
      },
    });
  }
  if (url.pathname === "/api/outlook/callback" && request.method === "GET") {
    const state = url.searchParams.get("state") ?? "";
    const cookie = request.headers
      .get("cookie")
      ?.split("; ")
      .find((v) => v.startsWith("dibs_oauth="))
      ?.slice(11);
    const [payload, signature] = state.split(".");
    if (
      !payload ||
      cookie !== state ||
      !constantTimeEqual(await signPayload(env.WORKOS_COOKIE_PASSWORD, payload), signature ?? "")
    )
      return new Response("Invalid OAuth state", { status: 400 });
    const decoded = JSON.parse(atob(payload)) as {
      organizationId: string;
      userId: string;
      employeeId: string;
      expires: number;
    };
    if (
      decoded.organizationId !== staff.organizationId ||
      decoded.userId !== staff.userId ||
      !Number.isFinite(decoded.expires) ||
      decoded.expires < Date.now()
    )
      return new Response("Expired OAuth state", { status: 400 });
    const employee = await canConnect(decoded.employeeId);
    if (!employee) return new Response("Forbidden", { status: 403 });
    const tokens = await exchange({
      grant_type: "authorization_code",
      code: url.searchParams.get("code") ?? "",
    });
    if (!tokens.refresh_token) throw new Error("Microsoft did not grant offline access");
    const me = (await (
      await graphRequest(tokens.access_token, "/me?$select=id,mail,userPrincipalName")
    ).json()) as {
      id: string;
      mail?: string;
      userPrincipalName?: string;
    };
    if (
      ![me.mail, me.userPrincipalName].some(
        (email) => email?.toLowerCase() === employee.email.toLowerCase(),
      )
    )
      return new Response("Sign into Microsoft with the selected employee's work account.", {
        status: 403,
      });
    await executeCommand(
      staff.organizationId,
      {
        type: "connectCalendar",
        connection: {
          employeeId: decoded.employeeId,
          microsoftUserId: me.id,
          accessToken: tokens.access_token,
          refreshToken: tokens.refresh_token,
          expiresAt: Date.now() + tokens.expires_in * 1000,
        },
      },
      { now: Date.now(), actor: "staff" },
    );
    return new Response(null, {
      status: 302,
      headers: {
        location: "/",
        "set-cookie": "dibs_oauth=; HttpOnly; Secure; SameSite=Lax; Path=/api/outlook; Max-Age=0",
      },
    });
  }
  return new Response("Not found", { status: 404 });
}
