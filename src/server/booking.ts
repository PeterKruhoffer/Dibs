import type {
  AvailableSlot,
  Booking,
  BookingType,
  CompanyCommand,
  CompanyState,
  CommandContext,
  Employee,
} from "../shared/contracts";

/** Connected calendars older than 15 minutes cannot receive new assignments. */
const FRESHNESS = 15 * 60_000;
const MINUTE = 60_000;
export class BookingError extends Error {
  constructor(
    public status: number,
    public code: string,
    message = code,
  ) {
    super(message);
    this.name = "BookingError";
  }
}
function assert(ok: unknown, code = "invalid_input", status = 400): asserts ok {
  if (!ok) throw new BookingError(status, code);
}
function string(value: unknown, max = 200, empty = false): asserts value is string {
  assert(typeof value === "string" && value.length <= max && (empty || value.trim().length > 0));
}
function date(value: unknown): number {
  string(value, 40);
  assert(/T.*(?:Z|[+-]\d\d:\d\d)$/.test(value));
  const n = Date.parse(value);
  assert(Number.isFinite(n));
  return n;
}
function zone(value: string) {
  string(value, 100);
  try {
    new Intl.DateTimeFormat("en", { timeZone: value }).format(0);
  } catch {
    throw new BookingError(400, "invalid_timezone");
  }
}
function integer(n: number, min: number, max: number) {
  assert(Number.isInteger(n) && n >= min && n <= max);
}
function iso(n: number) {
  return new Date(n).toISOString();
}
function overlap(a: number, b: number, c: number, d: number) {
  return a < d && c < b;
}
function range(p: { start: string; end: string }) {
  assert(date(p.end) > date(p.start));
}
function clock(s: string) {
  assert(typeof s === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(s));
  return Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
}
const formatters = new Map<string, Intl.DateTimeFormat>();
function local(n: number, timeZone: string) {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "short",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    formatters.set(timeZone, formatter);
  }
  const parts = formatter.formatToParts(n);
  const get = (key: string) => parts.find((p) => p.type === key)!.value;
  return {
    day: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday")),
    minute: +get("hour") * 60 + +get("minute"),
    date: `${get("year")}-${get("month")}-${get("day")}`,
  };
}
function validateEmployee(e: Employee) {
  string(e.id);
  string(e.name);
  string(e.email, 320);
  assert(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e.email));
  zone(e.timeZone);
  assert(typeof e.active === "boolean");
  assert(
    Array.isArray(e.workingHours) &&
      e.workingHours.length <= 100 &&
      Array.isArray(e.exceptions) &&
      e.exceptions.length <= 1000,
  );
  for (const h of e.workingHours) {
    integer(h.day, 0, 6);
    assert(clock(h.start) < clock(h.end));
  }
  for (const p of e.exceptions) {
    string(p.id);
    string(p.reason, 1000, true);
    range(p);
  }
  assert(["demo", "connected", "disconnected", "error"].includes(e.calendar.status));
  if (e.calendar.lastSyncedAt !== null) date(e.calendar.lastSyncedAt);
  assert(Array.isArray(e.calendar.busy) && e.calendar.busy.length <= 10000);
  for (const p of e.calendar.busy) {
    string(p.id);
    range(p);
  }
}
function validateType(t: BookingType, state: CompanyState) {
  string(t.id);
  string(t.name);
  string(t.description, 5000, true);
  string(t.subjectTemplate, 1000, true);
  string(t.descriptionTemplate, 10000, true);
  assert(typeof t.active === "boolean");
  integer(t.durationMinutes, 5, 1440);
  integer(t.bufferBeforeMinutes, 0, 1440);
  integer(t.bufferAfterMinutes, 0, 1440);
  integer(t.minimumNoticeHours, 0, 8760);
  integer(t.maximumAdvanceDays, 1, 366);
  integer(t.cancellationNoticeHours, 0, 8760);
  integer(t.slotIntervalMinutes, 5, 240);
  assert(
    Array.isArray(t.employeeIds) &&
      t.employeeIds.length <= 100 &&
      new Set(t.employeeIds).size === t.employeeIds.length,
  );
  for (const id of t.employeeIds)
    assert(
      state.employees.some((e) => e.id === id),
      "employee_not_found",
      404,
    );
  assert(
    Array.isArray(t.fields) &&
      t.fields.length <= 10 &&
      new Set(t.fields.map((f) => f.key)).size === t.fields.length,
  );
  for (const f of t.fields) {
    assert(
      /^[a-zA-Z][a-zA-Z0-9_]{0,49}$/.test(f.key) &&
        !["constructor", "prototype", "__proto__"].includes(f.key),
    );
    string(f.label);
    assert(
      typeof f.required === "boolean" &&
        ["text", "textarea", "select", "attachment"].includes(f.type),
    );
    if (f.type === "select") {
      assert(
        Array.isArray(f.options) &&
          f.options.length > 0 &&
          f.options.length <= 50 &&
          new Set(f.options).size === f.options.length,
      );
      for (const option of f.options) string(option);
    } else assert(f.options === undefined || f.options.length === 0);
  }
}
function eligible(
  state: CompanyState,
  t: BookingType,
  e: Employee,
  start: number,
  now: number,
  ignore?: string,
  fresh = true,
) {
  if (!e.active || !t.employeeIds.includes(e.id)) return false;
  if (
    fresh &&
    e.calendar.status !== "demo" &&
    (e.calendar.status !== "connected" ||
      e.calendar.lastSyncedAt === null ||
      now - date(e.calendar.lastSyncedAt) > FRESHNESS ||
      date(e.calendar.lastSyncedAt) > now + MINUTE)
  )
    return false;
  const a = start - t.bufferBeforeMinutes * MINUTE,
    b = start + (t.durationMinutes + t.bufferAfterMinutes) * MINUTE;
  const hours = e.workingHours.map((h) => ({
    day: h.day,
    start: clock(h.start),
    end: clock(h.end),
  }));
  // Check every actual UTC minute against local recurring hours. This handles gaps and repeated hours at DST transitions.
  for (let n = a; n < b; n += MINUTE) {
    const l = local(n, e.timeZone);
    if (!hours.some((h) => h.day === l.day && h.start <= l.minute && l.minute < h.end))
      return false;
  }
  if (e.exceptions.some((p) => overlap(a, b, date(p.start), date(p.end)))) return false;
  if (
    e.calendar.busy.some((p) => {
      if (ignore && p.bookingId === ignore) return false;
      // A mapped event awaiting cleanup is no longer an independent busy period.
      const linked = p.bookingId && state.bookings.find((b) => b.id === p.bookingId);
      if (linked && (linked.status === "cancelled" || linked.employeeId !== e.id)) return false;
      return overlap(a, b, date(p.start), date(p.end));
    })
  )
    return false;
  return !state.bookings.some((existing) => {
    if (existing.id === ignore || existing.employeeId !== e.id || existing.status === "cancelled")
      return false;
    const type = state.bookingTypes.find((x) => x.id === existing.bookingTypeId)!;
    return overlap(
      a,
      b,
      date(existing.start) - type.bufferBeforeMinutes * MINUTE,
      date(existing.end) + type.bufferAfterMinutes * MINUTE,
    );
  });
}
function typeFor(state: CompanyState, id: string) {
  const t = state.bookingTypes.find((t) => t.id === id);
  assert(t, "booking_type_not_found", 404);
  return t;
}
function startAllowed(t: BookingType, start: number, now: number) {
  assert(
    t.active &&
      start >= now + t.minimumNoticeHours * 3600000 &&
      start <= now + t.maximumAdvanceDays * 86400000,
    "outside_booking_window",
    409,
  );
  assert(start % MINUTE === 0, "invalid_start");
}
export function createCompany(id: string, name = "Acme"): CompanyState {
  string(id);
  string(name);
  return {
    id,
    name,
    timeZone: "Europe/Copenhagen",
    revision: 0,
    bookingTypes: [],
    employees: [],
    bookings: [],
    conflicts: [],
    deliveries: [],
    idempotency: {},
    apiCredentials: [],
    webhook: null,
    calendarConnections: [],
  };
}
export function getAvailability(
  state: CompanyState,
  bookingTypeId: string,
  from: string,
  to: string,
  now: number,
): AvailableSlot[] {
  assert(Number.isFinite(now));
  const t = typeFor(state, bookingTypeId),
    a = date(from),
    b = date(to);
  assert(b > a && b - a <= 31 * 86400000);
  if (!t.active) return [];
  const slots: AvailableSlot[] = [];
  for (let n = Math.ceil(a / MINUTE) * MINUTE; n + t.durationMinutes * MINUTE <= b; n += MINUTE) {
    if (
      n < now + t.minimumNoticeHours * 3600000 ||
      n > now + t.maximumAdvanceDays * 86400000 ||
      local(n, state.timeZone).minute % t.slotIntervalMinutes
    )
      continue;
    const capacity = state.employees.filter((e) => eligible(state, t, e, n, now)).length;
    if (capacity) slots.push({ start: iso(n), end: iso(n + t.durationMinutes * MINUTE), capacity });
  }
  return slots;
}
function fingerprint(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(fingerprint).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${fingerprint(v)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}
export function applyCommand(
  input: CompanyState,
  command: CompanyCommand,
  context: CommandContext,
): CompanyState {
  try {
    return applyCommandImpl(input, command, context);
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError)
      throw new BookingError(400, "invalid_input");
    throw error;
  }
}
function applyCommandImpl(
  input: CompanyState,
  command: CompanyCommand,
  context: CommandContext,
): CompanyState {
  const state = structuredClone(input),
    c = command,
    now = context.now;
  assert(Number.isFinite(now) && ["staff", "member", "system"].includes(context.actor));
  assert(c && typeof c.type === "string");
  const systemCommands = [
    "calendarRefresh",
    "calendarError",
    "invalidateCalendar",
    "calendarChange",
    "deliveryResult",
  ];
  if (systemCommands.includes(c.type)) assert(context.actor === "system", "forbidden", 403);
  else if (!["createBooking", "cancelBooking", "rescheduleBooking"].includes(c.type))
    assert(context.actor === "staff" || context.actor === "system", "forbidden", 403);
  const id = (prefix: string) =>
    `${prefix}_${state.revision + 1}_${state.deliveries.length}_${state.bookings.length}_${state.conflicts.length}`;
  const booking = (key: string) => {
    string(key);
    const b = state.bookings.find((b) => b.id === key);
    assert(b, "booking_not_found", 404);
    return b;
  };
  const employee = (key: string) => {
    string(key);
    const e = state.employees.find((e) => e.id === key);
    assert(e, "employee_not_found", 404);
    return e;
  };
  const conflict = (b: Booking, reason: string) => {
    if (!state.conflicts.some((x) => x.bookingId === b.id && x.reason === reason && !x.resolvedAt))
      state.conflicts.push({
        id: id("conflict"),
        bookingId: b.id,
        reason,
        createdAt: iso(now),
        resolvedAt: null,
      });
  };
  const enqueue = (
    b: Booking,
    event: CompanyState["deliveries"][number]["event"],
    calendar = true,
    webhook = true,
  ) => {
    if (calendar) b.syncStatus = "pending";
    for (const kind of ["calendar", "webhook"] as const) {
      if (kind === "calendar" ? !calendar : !state.webhook || !webhook) continue;
      state.deliveries.push({
        id: id("delivery"),
        kind,
        bookingId: b.id,
        event,
        bookingVersion: b.version,
        payload: structuredClone(b),
        status: "pending",
        attempts: 0,
        nextAttemptAt: iso(now),
        lastError: null,
        createdAt: iso(now),
      });
    }
  };
  const touch = (b: Booking) => {
    b.version++;
    b.updatedAt = iso(now);
  };
  const detect = () => {
    for (const b of state.bookings)
      if (
        b.status === "confirmed" &&
        date(b.end) > now &&
        !eligible(
          state,
          typeFor(state, b.bookingTypeId),
          employee(b.employeeId),
          date(b.start),
          now,
          b.id,
          false,
        )
      )
        conflict(b, "Employee availability changed");
  };
  const choose = (t: BookingType, start: number, ignore?: string) => {
    const candidates = state.employees.filter((e) => eligible(state, t, e, start, now, ignore));
    const load = (e: Employee) =>
      state.bookings.filter(
        (b) =>
          b.id !== ignore && b.employeeId === e.id && b.status === "confirmed" && date(b.end) > now,
      ).length;
    candidates.sort((a, b) => load(a) - load(b) || a.id.localeCompare(b.id));
    assert(candidates[0], "slot_unavailable", 409);
    return candidates[0];
  };
  switch (c.type) {
    case "saveCompany":
      string(c.name);
      zone(c.timeZone);
      state.name = c.name;
      state.timeZone = c.timeZone;
      break;
    case "saveBookingType": {
      validateType(c.bookingType, state);
      const old = state.bookingTypes.find((t) => t.id === c.bookingType.id);
      if (old && state.bookings.some((b) => b.bookingTypeId === old.id && b.status === "confirmed"))
        assert(old.durationMinutes === c.bookingType.durationMinutes, "duration_in_use", 409);
      if (old) Object.assign(old, structuredClone(c.bookingType));
      else {
        assert(state.bookingTypes.length < 100, "booking_type_limit", 409);
        state.bookingTypes.push(structuredClone(c.bookingType));
      }
      detect();
      break;
    }
    case "saveEmployee": {
      validateEmployee(c.employee);
      const old = state.employees.find((e) => e.id === c.employee.id);
      const next = structuredClone(c.employee);
      if (old) {
        next.calendar = old.calendar;
        Object.assign(old, next);
      } else {
        assert(state.employees.length < 100, "employee_limit", 409);
        if (context.actor !== "system")
          assert(
            next.calendar.status === "disconnected" ||
              (state.id === "demo-acme" && next.calendar.status === "demo"),
            "untrusted_calendar",
            403,
          );
        if (context.actor !== "system" && next.calendar.status === "disconnected")
          next.calendar = { status: "disconnected", lastSyncedAt: null, busy: [] };
        state.employees.push(next);
      }
      detect();
      break;
    }
    case "createBooking": {
      string(c.idempotencyKey);
      string(c.memberId);
      if (c.memberName !== undefined) string(c.memberName);
      const fp = fingerprint(c);
      const prior = Object.hasOwn(state.idempotency, c.idempotencyKey)
        ? state.idempotency[c.idempotencyKey]
        : undefined;
      if (prior) {
        assert(prior.fingerprint === fp, "idempotency_conflict", 409);
        return state;
      }
      const t = typeFor(state, c.bookingTypeId),
        start = date(c.start);
      startAllowed(t, start, now);
      assert(local(start, state.timeZone).minute % t.slotIntervalMinutes === 0, "invalid_start");
      assert(c.answers && typeof c.answers === "object" && !Array.isArray(c.answers));
      for (const [key, value] of Object.entries(c.answers)) {
        const field = t.fields.find((f) => f.key === key);
        assert(field, "unknown_field");
        string(value, 5000, true);
        if (field.type === "select") assert(field.options?.includes(value), "invalid_option");
      }
      for (const f of t.fields)
        if (f.required)
          assert(Object.hasOwn(c.answers, f.key) && c.answers[f.key].trim(), "required_field");
      const e = choose(t, start);
      const b: Booking = {
        id: id("booking"),
        bookingTypeId: t.id,
        employeeId: e.id,
        memberId: c.memberId,
        ...(c.memberName ? { memberName: c.memberName } : {}),
        start: iso(start),
        end: iso(start + t.durationMinutes * MINUTE),
        answers: structuredClone(c.answers),
        status: "confirmed",
        syncStatus: "pending",
        createdAt: iso(now),
        updatedAt: iso(now),
        version: 1,
      };
      state.bookings.push(b);
      Object.defineProperty(state.idempotency, c.idempotencyKey, {
        value: { fingerprint: fp, bookingId: b.id },
        enumerable: true,
        writable: true,
        configurable: true,
      });
      enqueue(b, "booking.created");
      break;
    }
    case "cancelBooking":
    case "rescheduleBooking":
    case "reassignBooking": {
      const b = booking(c.bookingId),
        t = typeFor(state, b.bookingTypeId);
      if (c.type === "cancelBooking" && b.status === "cancelled") return state;
      assert(b.status === "confirmed", "booking_cancelled", 409);
      if (context.actor === "member")
        assert(date(b.start) - now >= t.cancellationNoticeHours * 3600000, "cutoff_passed", 409);
      if (c.type === "cancelBooking") b.status = "cancelled";
      else if (c.type === "rescheduleBooking") {
        const n = date(c.start);
        startAllowed(t, n, now);
        assert(local(n, state.timeZone).minute % t.slotIntervalMinutes === 0, "invalid_start");
        const e = choose(t, n, b.id);
        if (e.id !== b.employeeId) {
          enqueue({ ...b, status: "cancelled" }, "booking.cancelled", true, false);
          delete b.outlookEventId;
        }
        b.employeeId = e.id;
        b.start = iso(n);
        b.end = iso(n + t.durationMinutes * MINUTE);
      } else {
        const e = employee(c.employeeId);
        assert(eligible(state, t, e, date(b.start), now, b.id), "slot_unavailable", 409);
        if (e.id === b.employeeId) return state;
        enqueue({ ...b, status: "cancelled" }, "booking.cancelled", true, false);
        b.employeeId = e.id;
        delete b.outlookEventId;
      }
      touch(b);
      enqueue(
        b,
        c.type === "cancelBooking"
          ? "booking.cancelled"
          : c.type === "rescheduleBooking"
            ? "booking.rescheduled"
            : "booking.reassigned",
      );
      break;
    }
    case "resolveConflict": {
      const x = state.conflicts.find((x) => x.id === c.conflictId);
      assert(x, "conflict_not_found", 404);
      const b = booking(x.bookingId);
      assert(
        b.status === "cancelled" ||
          eligible(
            state,
            typeFor(state, b.bookingTypeId),
            employee(b.employeeId),
            date(b.start),
            now,
            b.id,
            false,
          ),
        "conflict_unresolved",
        409,
      );
      x.resolvedAt = iso(now);
      break;
    }
    case "saveWebhook": {
      string(c.url, 2000, true);
      string(c.secret, 500, true);
      if (!c.url) state.webhook = null;
      else {
        let url: URL;
        try {
          url = new URL(c.url);
        } catch {
          throw new BookingError(400, "invalid_url");
        }
        assert(
          url.protocol === "https:" && !url.username && !url.password && c.secret.length >= 16,
          "invalid_webhook",
        );
        state.webhook = { url: c.url, secret: c.secret };
      }
      break;
    }
    case "addApiCredential": {
      const a = c.credential;
      string(a.id);
      string(a.name);
      string(a.prefix);
      string(a.hash, 1000);
      date(a.createdAt);
      assert(
        a.revokedAt === null && !state.apiCredentials.some((x) => x.id === a.id),
        "invalid_credential",
      );
      state.apiCredentials.push(structuredClone(a));
      break;
    }
    case "revokeApiCredential": {
      const a = state.apiCredentials.find((x) => x.id === c.credentialId);
      assert(a, "credential_not_found", 404);
      a.revokedAt = iso(now);
      break;
    }
    case "connectCalendar":
    case "calendarRefresh": {
      const key = c.type === "connectCalendar" ? c.connection.employeeId : c.employeeId;
      const e = employee(key);
      const connection = c.connection;
      const sameConnection = state.calendarConnections.some(
        (x) => x.employeeId === key && x.microsoftUserId === connection?.microsoftUserId,
      );
      if (connection) {
        assert(connection.employeeId === key);
        string(connection.accessToken, 20000);
        string(connection.refreshToken, 20000);
        string(connection.microsoftUserId);
        assert(Number.isFinite(connection.expiresAt));
        assert(
          !state.calendarConnections.some(
            (x) => x.employeeId !== key && x.microsoftUserId === connection.microsoftUserId,
          ),
          "calendar_already_assigned",
          409,
        );
        state.calendarConnections = state.calendarConnections.filter((x) => x.employeeId !== key);
        state.calendarConnections.push(structuredClone(connection));
      }
      if (c.type === "calendarRefresh") {
        assert(Array.isArray(c.busy) && c.busy.length <= 10000);
        for (const p of c.busy) {
          string(p.id);
          range(p);
        }
        e.calendar.busy = structuredClone(c.busy);
        e.calendar.lastSyncedAt = iso(now);
        e.calendar.status = "connected";
      } else {
        e.calendar.status = "connected";
        if (!sameConnection) e.calendar.lastSyncedAt = null;
      }
      detect();
      break;
    }
    case "disconnectCalendar": {
      const e = employee(c.employeeId);
      e.calendar.status = "disconnected";
      e.calendar.lastSyncedAt = null;
      state.calendarConnections = state.calendarConnections.filter((x) => x.employeeId !== e.id);
      break;
    }
    case "calendarError": {
      const e = employee(c.employeeId);
      e.calendar.status = "error";
      e.calendar.lastSyncedAt = null;
      break;
    }
    case "invalidateCalendar":
      employee(c.employeeId).calendar.lastSyncedAt = null;
      break;
    case "calendarChange": {
      const b = booking(c.bookingId);
      const expectedVersion = c.expectedVersion;
      if (expectedVersion !== undefined) {
        integer(expectedVersion, 1, Number.MAX_SAFE_INTEGER);
        assert(expectedVersion === b.version, "booking_version_conflict", 409);
      }
      if (c.cancelled !== undefined) assert(typeof c.cancelled === "boolean");
      if (b.status === "cancelled") return state;
      if (c.cancelled) {
        b.status = "cancelled";
        touch(b);
        b.syncStatus = "synced";
        enqueue(b, "booking.cancelled", false);
      } else {
        const t = typeFor(state, b.bookingTypeId);
        let a: number, z: number;
        try {
          a = date(c.start ?? b.start);
          z = date(c.end ?? b.end);
        } catch {
          conflict(b, "Invalid calendar change");
          break;
        }
        if (a === date(b.start) && z === date(b.end)) return state;
        if (
          a < now ||
          z - a !== t.durationMinutes * MINUTE ||
          !eligible(state, t, employee(b.employeeId), a, now, b.id, false)
        )
          conflict(b, "Invalid calendar change");
        else {
          b.start = iso(a);
          b.end = iso(z);
          touch(b);
          b.syncStatus = "synced";
          enqueue(b, "booking.rescheduled", false);
        }
      }
      break;
    }
    case "retryDelivery": {
      const d = state.deliveries.find((d) => d.id === c.deliveryId);
      assert(d, "delivery_not_found", 404);
      if (d.status !== "delivered") {
        d.status = "pending";
        d.nextAttemptAt = iso(now);
      }
      break;
    }
    case "deliveryResult": {
      const d = state.deliveries.find((d) => d.id === c.deliveryId);
      assert(d, "delivery_not_found", 404);
      assert(typeof c.success === "boolean");
      if (c.error !== undefined) string(c.error, 2000, true);
      if (c.outlookEventId !== undefined) string(c.outlookEventId, 1000);
      if (d.status === "delivered") return state;
      d.attempts++;
      d.status = c.success ? "delivered" : "failed";
      d.lastError = c.success ? null : (c.error ?? "Delivery failed");
      d.nextAttemptAt = iso(now + Math.min(3600000, 30000 * 2 ** Math.min(d.attempts - 1, 20)));
      const b = booking(d.bookingId);
      if (
        d.kind === "calendar" &&
        b.version === d.bookingVersion &&
        b.employeeId === d.payload.employeeId
      ) {
        b.syncStatus = c.success ? "synced" : "error";
        if (c.success && c.outlookEventId) b.outlookEventId = c.outlookEventId;
      }
      break;
    }
    default:
      throw new BookingError(400, "unknown_command");
  }
  state.revision++;
  return state;
}

export function createDemoCompany(now: number): CompanyState {
  let state = createCompany("demo-acme", "Acme");
  const ctx: CommandContext = { now, actor: "staff" };
  for (const [id, name] of [
    ["alex", "Alex Morgan"],
    ["sam", "Sam Taylor"],
    ["jordan", "Jordan Lee"],
  ])
    state = applyCommand(
      state,
      {
        type: "saveEmployee",
        employee: {
          id,
          name,
          email: `${id}@acme.example`,
          timeZone: "Europe/Copenhagen",
          active: true,
          workingHours: [1, 2, 3, 4, 5].map((day) => ({ day, start: "09:00", end: "17:00" })),
          exceptions: [],
          calendar: { status: "demo", lastSyncedAt: iso(now), busy: [] },
        },
      },
      ctx,
    );
  for (const [id, name, duration] of [
    ["consultation", "Resume feedback", 30],
    ["review", "Career consultation", 45],
  ] as const)
    state = applyCommand(
      state,
      {
        type: "saveBookingType",
        bookingType: {
          id,
          name,
          description: "Meet with an Acme advisor to plan your next career step.",
          durationMinutes: duration,
          bufferBeforeMinutes: 0,
          bufferAfterMinutes: 15,
          minimumNoticeHours: 1,
          maximumAdvanceDays: 60,
          cancellationNoticeHours: 24,
          slotIntervalMinutes: 30,
          employeeIds: state.employees.map((e) => e.id),
          fields: [
            {
              key: "goals",
              label: "What would you like help with?",
              type: "textarea",
              required: true,
            },
            {
              key: "resume",
              label: "Acme resume attachment reference",
              type: "attachment",
              required: false,
            },
          ],
          subjectTemplate: "{{bookingType}} · {{memberName}}",
          descriptionTemplate: "Goals: {{goals}}\nAcme attachment: {{resume}}",
          active: true,
        },
      },
      ctx,
    );
  for (let i = 0; i < 5; i++) {
    const bookingTypeId = i % 2 ? "review" : "consultation";
    const slots = getAvailability(
      state,
      bookingTypeId,
      iso(now + 86400000),
      iso(now + 7 * 86400000),
      now,
    );
    if (!slots.length) break;
    state = applyCommand(
      state,
      {
        type: "createBooking",
        bookingTypeId,
        start: slots[Math.min(i * 4, slots.length - 1)].start,
        memberId: `example-member-${i}`,
        memberName: [
          "Emma Jensen",
          "Oliver Nielsen",
          "Sofia Hansen",
          "Noah Larsen",
          "Freja Petersen",
        ][i],
        answers: {
          goals: [
            "Review my resume for a product manager role",
            "Plan a move from consulting into technology",
            "Tailor my resume for graduate positions",
            "Prepare for a salary negotiation",
            "Explain a career break in my applications",
          ][i],
          resume: `acme://attachments/example-resume-${i + 1}.pdf`,
        },
        idempotencyKey: `demo-${i}`,
      },
      ctx,
    );
  }
  if (state.bookings[0]) {
    const b = state.bookings[0],
      e = state.employees.find((e) => e.id === b.employeeId)!;
    e.exceptions.push({
      id: "demo-exception",
      start: b.start,
      end: b.end,
      reason: "Team workshop",
    });
    state = applyCommand(state, { type: "saveEmployee", employee: e }, ctx);
  }
  state.employees[2].calendar.status = "disconnected";
  return state;
}
