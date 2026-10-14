import { expect, test } from "vite-plus/test";
import {
  applyCommand,
  BookingError,
  createCompany,
  createDemoCompany,
  getAvailability,
} from "../src/server/booking";
import type { BookingType, CompanyCommand, CompanyState, Employee } from "../src/shared/contracts";

const now = Date.parse("2026-03-01T00:00:00Z");
const start = "2026-03-02T10:00:00Z";
const staff = { now, actor: "staff" } as const;
const system = { now, actor: "system" } as const;
function run(s: CompanyState, c: CompanyCommand) {
  return applyCommand(s, c, staff);
}
function fixture(count = 1, timeZone = "UTC") {
  let s = createCompany("tenant");
  s = run(s, { type: "saveCompany", name: "Acme", timeZone: "UTC" });
  for (let i = 0; i < count; i++) {
    const employee: Employee = {
      id: `e${i}`,
      name: `Team ${i}`,
      email: `team${i}@acme.example`,
      timeZone,
      active: true,
      workingHours: Array.from({ length: 7 }, (_, day) => ({ day, start: "09:00", end: "17:00" })),
      exceptions: [],
      calendar: { status: "demo", lastSyncedAt: null, busy: [] },
    };
    s = applyCommand(s, { type: "saveEmployee", employee }, system);
  }
  for (const id of ["a", "b"]) {
    const bookingType: BookingType = {
      id,
      name: id,
      description: "",
      durationMinutes: 30,
      bufferBeforeMinutes: 0,
      bufferAfterMinutes: 15,
      minimumNoticeHours: 0,
      maximumAdvanceDays: 90,
      cancellationNoticeHours: 24,
      slotIntervalMinutes: 15,
      employeeIds: s.employees.map((e) => e.id),
      fields: [
        {
          key: "topic",
          label: "Topic",
          type: "select",
          required: true,
          options: ["Design", "Research"],
        },
      ],
      subjectTemplate: "",
      descriptionTemplate: "",
      active: true,
    };
    s = run(s, { type: "saveBookingType", bookingType });
  }
  return s;
}
function create(key: string, bookingTypeId = "a", at = start): CompanyCommand {
  return {
    type: "createBooking",
    bookingTypeId,
    start: at,
    memberId: "member",
    answers: { topic: "Design" },
    idempotencyKey: key,
  };
}

test("shared capacity, buffers, cancellation, and transactional failures", () => {
  const original = fixture();
  const s = run(original, create("one"));
  expect(original.bookings).toHaveLength(0);
  expect(() => run(s, create("two", "b"))).toThrow(BookingError);
  expect(() => run(s, create("buffer", "b", "2026-03-02T10:30:00Z"))).toThrow(BookingError);
  expect(run(s, create("edge", "b", "2026-03-02T10:45:00Z")).bookings).toHaveLength(2);
  const cancelled = run(s, { type: "cancelBooking", bookingId: s.bookings[0].id });
  expect(run(cancelled, create("two", "b")).bookings).toHaveLength(2);
  expect(s.bookings[0].status).toBe("confirmed");
});
test("least load allocation and tenant isolation", () => {
  let s = run(fixture(2), create("one"));
  s = run(s, create("two", "b", "2026-03-02T11:00:00Z"));
  expect(s.bookings.map((b) => b.employeeId)).toEqual(["e0", "e1"]);
  expect(fixture().bookings).toHaveLength(0);
});
test("required fields, options and stable idempotency", () => {
  const s = fixture();
  const c = create("one");
  expect(c.type).toBe("createBooking");
  if (c.type !== "createBooking") return;
  expect(() => run(s, { ...c, answers: {} })).toThrow();
  expect(() => run(s, { ...c, answers: { topic: "Other" } })).toThrow();
  const booked = run(s, c);
  expect(run(booked, c)).toEqual(booked);
  expect(() => run(booked, { ...c, memberId: "different" })).toThrow(/idempotency_conflict/);
});
test("exceptions and busy calendar refresh flag conflicts without deleting bookings", () => {
  let s = run(fixture(), create("one"));
  const e = structuredClone(s.employees[0]);
  e.exceptions.push({ id: "holiday", start, end: "2026-03-02T11:00:00Z", reason: "Workshop" });
  s = run(s, { type: "saveEmployee", employee: e });
  expect(s.conflicts).toHaveLength(1);
  expect(s.bookings[0].status).toBe("confirmed");
  s = applyCommand(
    s,
    {
      type: "calendarRefresh",
      employeeId: "e0",
      busy: [{ id: "external", start, end: "2026-03-02T11:00:00Z" }],
    },
    system,
  );
  expect(s.conflicts).toHaveLength(1);
});
test("disconnected and stale calendars pause assignments, refresh restores them", () => {
  let s = fixture();
  s = run(s, { type: "disconnectCalendar", employeeId: "e0" });
  expect(() => run(s, create("one"))).toThrow();
  s = applyCommand(s, { type: "calendarRefresh", employeeId: "e0", busy: [] }, system);
  expect(run(s, create("one")).bookings).toHaveLength(1);
  expect(() => applyCommand(s, create("one"), { ...staff, now: now + 15 * 60000 + 1 })).toThrow();
});
test("retry backoff stays durable and stale results cannot sync newer versions", () => {
  let s = run(fixture(), create("one"));
  const deliveryId = s.deliveries[0].id;
  for (let i = 0; i < 12; i++)
    s = applyCommand(
      s,
      { type: "deliveryResult", deliveryId, success: false, error: "Unavailable" },
      system,
    );
  expect(s.deliveries[0].attempts).toBe(12);
  expect(Date.parse(s.deliveries[0].nextAttemptAt) - now).toBe(3600000);
  expect(s.deliveries[0].status).toBe("failed");
  s = run(s, {
    type: "rescheduleBooking",
    bookingId: s.bookings[0].id,
    start: "2026-03-02T12:00:00Z",
  });
  s = applyCommand(
    s,
    { type: "deliveryResult", deliveryId, success: true, outlookEventId: "old-event" },
    system,
  );
  expect(s.bookings[0].syncStatus).toBe("pending");
  expect(s.bookings[0].outlookEventId).toBeUndefined();
});
test("calendar changes emit only webhooks and invalid moves preserve canonical times", () => {
  let s = run(fixture(), {
    type: "saveWebhook",
    url: "https://acme.example/webhook",
    secret: "example-secret-long-enough",
  });
  s = run(s, create("one"));
  const b = s.bookings[0];
  const before = s.deliveries.length;
  s = applyCommand(
    s,
    {
      type: "calendarChange",
      bookingId: b.id,
      start: "2026-03-02T12:00:00Z",
      end: "2026-03-02T12:30:00Z",
    },
    system,
  );
  expect(s.deliveries.slice(before).map((d) => d.kind)).toEqual(["webhook"]);
  s = applyCommand(
    s,
    {
      type: "calendarChange",
      bookingId: b.id,
      start: "2026-03-02T23:00:00Z",
      end: "2026-03-02T23:30:00Z",
    },
    system,
  );
  expect(s.bookings[0].start).toBe("2026-03-02T12:00:00.000Z");
  expect(s.conflicts).toHaveLength(1);
  s = applyCommand(s, { type: "calendarChange", bookingId: b.id, cancelled: true }, system);
  expect(s.bookings[0].status).toBe("cancelled");
  expect(s.deliveries.at(-1)?.kind).toBe("webhook");
});
test("reassignment queues old calendar cleanup and new assignment", () => {
  let s = run(fixture(2), create("one"));
  s = run(s, { type: "reassignBooking", bookingId: s.bookings[0].id, employeeId: "e1" });
  expect(s.deliveries.slice(1).map((d) => [d.event, d.payload.employeeId])).toEqual([
    ["booking.cancelled", "e0"],
    ["booking.reassigned", "e1"],
  ]);
});
test("member cutoff applies while staff can override it", () => {
  const s = run(fixture(), create("one"));
  const c: CompanyCommand = { type: "cancelBooking", bookingId: s.bookings[0].id };
  const near = Date.parse(start) - 3600000;
  expect(() => applyCommand(s, c, { now: near, actor: "member" })).toThrow(/cutoff_passed/);
  expect(applyCommand(s, c, { now: near, actor: "staff" }).bookings[0].status).toBe("cancelled");
});
test("employee timezone differs from company and tracks DST", () => {
  const s = fixture(1, "America/New_York");
  const slots = (day: string) =>
    getAvailability(s, "a", `${day}T12:00:00Z`, `${day}T16:00:00Z`, now);
  expect(slots("2026-03-06")[0].start).toBe("2026-03-06T14:00:00.000Z");
  expect(slots("2026-03-09")[0].start).toBe("2026-03-09T13:00:00.000Z");
});
test("DST repeated hour offers both real instants and spring gap offers none", () => {
  let s = fixture(1, "America/New_York");
  const e = structuredClone(s.employees[0]);
  e.workingHours = [{ day: 0, start: "01:00", end: "03:00" }];
  s = run(s, { type: "saveEmployee", employee: e });
  const t = { ...s.bookingTypes[0], maximumAdvanceDays: 366, bufferAfterMinutes: 0 };
  s = run(s, { type: "saveBookingType", bookingType: t });
  const fall = getAvailability(s, "a", "2026-11-01T05:00:00Z", "2026-11-01T07:00:00Z", now);
  expect(fall.some((x) => x.start === "2026-11-01T05:00:00.000Z")).toBe(true);
  expect(fall.some((x) => x.start === "2026-11-01T06:00:00.000Z")).toBe(true);
  e.workingHours = [{ day: 0, start: "02:00", end: "03:00" }];
  s = run(s, { type: "saveEmployee", employee: e });
  expect(getAvailability(s, "a", "2026-03-08T06:00:00Z", "2026-03-08T08:00:00Z", now)).toEqual([]);
});
test("demo contains realistic configuration, pending work and conflicts", () => {
  const s = createDemoCompany(now);
  expect(s.id).toBe("demo-acme");
  expect(s.bookingTypes.map((t) => [t.name, t.durationMinutes])).toEqual([
    ["Resume feedback", 30],
    ["Career consultation", 45],
  ]);
  expect(s.bookingTypes.every((t) => t.subjectTemplate.includes("{{bookingType}}"))).toBe(true);
  expect(s.bookingTypes.every((t) => t.descriptionTemplate.includes("{{resume}}"))).toBe(true);
  expect(s.bookings.every((b) => b.answers.resume.startsWith("acme://attachments/"))).toBe(true);
  expect(s.employees).toHaveLength(3);
  expect(s.bookingTypes).toHaveLength(2);
  expect(s.bookings.length).toBeGreaterThan(2);
  expect(s.conflicts.length).toBeGreaterThan(0);
  expect(s.deliveries.some((d) => d.status === "pending")).toBe(true);
});
test("unlinked external busy periods block assignments and buffers", () => {
  let s = fixture();
  s = applyCommand(
    s,
    {
      type: "calendarRefresh",
      employeeId: "e0",
      busy: [{ id: "meeting", start: "2026-03-02T10:30:00Z", end: "2026-03-02T11:00:00Z" }],
    },
    system,
  );
  expect(() => run(s, create("one"))).toThrow(/slot_unavailable/);
  expect(getAvailability(s, "a", start, "2026-03-02T11:00:00Z", now)).toEqual([]);
});
test("runtime validation bounds fields and rejects invalid timezones without mutation", () => {
  const s = fixture();
  const before = structuredClone(s);
  expect(() => run(s, { type: "saveCompany", name: "Acme", timeZone: "Not/A_Zone" })).toThrow(
    BookingError,
  );
  expect(() =>
    run(s, {
      type: "saveBookingType",
      bookingType: {
        ...s.bookingTypes[0],
        fields: Array.from({ length: 11 }, (_, i) => ({
          key: `f${i}`,
          label: "Field",
          required: false,
          type: "text",
        })),
      },
    }),
  ).toThrow(BookingError);
  expect(() =>
    run(s, { type: "saveEmployee", employee: null } as unknown as CompanyCommand),
  ).toThrow(BookingError);
  expect(s).toEqual(before);
});

test("conflicts cannot be dismissed until the schedule is repaired or booking cancelled", () => {
  let s = run(fixture(), create("one"));
  const e = structuredClone(s.employees[0]);
  e.exceptions.push({ id: "leave", start, end: "2026-03-02T11:00:00Z", reason: "Leave" });
  s = run(s, { type: "saveEmployee", employee: e });
  const resolve: CompanyCommand = { type: "resolveConflict", conflictId: s.conflicts[0].id };
  expect(() => run(s, resolve)).toThrow(/conflict_unresolved/);
  expect(s.conflicts[0].resolvedAt).toBeNull();
  const repaired = run(s, { type: "saveEmployee", employee: { ...e, exceptions: [] } });
  expect(run(repaired, resolve).conflicts[0].resolvedAt).not.toBeNull();
  s = run(s, { type: "cancelBooking", bookingId: s.bookings[0].id });
  expect(run(s, resolve).conflicts[0].resolvedAt).not.toBeNull();
});

test("staff cannot mint trusted calendars and cannot overwrite an existing calendar", () => {
  const s = fixture();
  const employee = { ...s.employees[0], id: "new" };
  expect(() => run(s, { type: "saveEmployee", employee })).toThrow(/untrusted_calendar/);
  expect(() =>
    run(s, {
      type: "saveEmployee",
      employee: { ...employee, calendar: { ...employee.calendar, status: "connected" } },
    }),
  ).toThrow(/untrusted_calendar/);
  const saved = run(s, {
    type: "saveEmployee",
    employee: {
      ...s.employees[0],
      calendar: { status: "disconnected", busy: [], lastSyncedAt: null },
    },
  });
  expect(saved.employees[0].calendar).toEqual(s.employees[0].calendar);
});

test("calendar echoes are no-ops and past moves preserve the booked time", () => {
  const s = run(fixture(), create("one"));
  const b = s.bookings[0];
  for (const change of [{}, { start: b.start, end: b.end }])
    expect(applyCommand(s, { type: "calendarChange", bookingId: b.id, ...change }, system)).toEqual(
      s,
    );
  const moved = applyCommand(
    s,
    {
      type: "calendarChange",
      bookingId: b.id,
      start: "2026-02-28T10:00:00Z",
      end: "2026-02-28T10:30:00Z",
    },
    system,
  );
  expect(moved.bookings[0]).toEqual(b);
  expect(moved.conflicts).toHaveLength(1);
});

test("historical bookings do not acquire new availability conflicts", () => {
  const s = run(fixture(), create("one"));
  const e = { ...s.employees[0], workingHours: [] };
  const changed = applyCommand(
    s,
    { type: "saveEmployee", employee: e },
    { ...staff, now: Date.parse("2026-03-03T00:00:00Z") },
  );
  expect(changed.conflicts).toEqual([]);
});

test("mapped calendar cleanup after reassignment does not create a false conflict", () => {
  let s = run(fixture(2), create("one"));
  const b = s.bookings[0];
  s = applyCommand(
    s,
    {
      type: "calendarRefresh",
      employeeId: "e0",
      busy: [{ id: "old-event", bookingId: b.id, start: b.start, end: b.end }],
    },
    system,
  );
  s = run(s, { type: "reassignBooking", bookingId: b.id, employeeId: "e1" });
  s = run(s, create("two"));
  expect(s.bookings[1].employeeId).toBe("e0");
  s = run(s, { type: "saveEmployee", employee: s.employees[0] });
  expect(s.conflicts).toEqual([]);
});

test("availability uses absolute UTC bounds and rejects queries over 31 days", () => {
  const s = fixture();
  expect(
    getAvailability(s, "a", "2026-03-02T11:00:00+01:00", "2026-03-02T12:00:00+01:00", now),
  ).toEqual(getAvailability(s, "a", start, "2026-03-02T11:00:00Z", now));
  expect(() => getAvailability(s, "a", start, "2026-04-03T10:00:00Z", now)).toThrow(BookingError);
});

test("stale inbound calendar versions cannot overwrite a booking", () => {
  const s = run(fixture(), create("one"));
  const command = {
    type: "calendarChange",
    bookingId: s.bookings[0].id,
    cancelled: true,
    expectedVersion: 2,
  } as const;
  expect(() => applyCommand(s, command, system)).toThrow(/booking_version_conflict/);
});
