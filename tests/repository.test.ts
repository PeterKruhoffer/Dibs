import { DatabaseSync } from "node:sqlite";
import { expect, test, vi } from "vite-plus/test";
import {
  authenticateApiKey,
  digest,
  executeCommand,
  readCompany,
  withRuntime,
} from "../src/server/repository";
import { CompanyObject } from "../src/worker";
import type { RuntimeEnv, ObjectState, Statement } from "../src/server/cloudflare-types";
import { createDemoCompany, getAvailability } from "../src/server/booking";
import { signPayload } from "../src/server/integrations";

vi.mock("@tanstack/react-start/server-entry", () => ({
  default: { fetch: () => new Response("test") },
}));
function fixture() {
  const db = new DatabaseSync(":memory:");
  const alarm = vi.fn().mockResolvedValue(undefined);
  const storage: ObjectState["storage"] = {
    sql: {
      exec<T>(sql: string, ...params: unknown[]): Iterable<T> {
        const query = db.prepare(sql);
        if (sql.startsWith("SELECT")) return query.all(...(params as string[])) as T[];
        query.run(...(params as string[]));
        return [];
      },
    },
    transactionSync<T>(action: () => T): T {
      db.exec("BEGIN");
      try {
        const result = action();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    getAlarm: async () => null,
    setAlarm: alarm,
  };
  let company: CompanyObject;
  const index = new Map<string, string>();
  const env: RuntimeEnv = {
    COMPANIES: { getByName: () => ({ fetch: (request) => company.fetch(request) }) },
    DELIVERIES: { send: vi.fn().mockRejectedValue(new Error("queue unavailable")) },
    WORKOS_COOKIE_PASSWORD: "repository-test-password-at-least-32-characters",
    REGISTRY: {
      prepare(sql) {
        let values: unknown[] = [];
        const statement: Statement = {
          bind(...args) {
            values = args;
            return statement;
          },
          async first<T>() {
            return (
              index.has(String(values[0])) ? { company_id: index.get(String(values[0])) } : null
            ) as T | null;
          },
          async all<T>() {
            return { results: [] as T[] };
          },
          async run() {
            if (sql.startsWith("INSERT INTO api_keys"))
              index.set(String(values[0]), String(values[1]));
          },
        };
        return statement;
      },
    },
  };
  company = new CompanyObject({ storage }, env);
  return {
    env,
    alarm,
    persisted: () => JSON.stringify(db.prepare("SELECT * FROM company").all()),
    reopen: () => {
      company = new CompanyObject({ storage }, env);
    },
    close: () => db.close(),
  };
}
test("production repository fails closed without bindings", async () => {
  await expect(readCompany("real-org")).rejects.toThrow("bindings");
  await expect(authenticateApiKey("secret")).rejects.toThrow("bindings");
});
test("competing bookings cannot claim the same employee; booking and pending delivery survive queue failure", async () => {
  const f = fixture();
  try {
    await withRuntime(f.env, async () => {
      const now = Date.parse("2026-10-14T08:00:00Z");
      const demo = createDemoCompany(now);
      const employee = demo.employees[0];
      const type = { ...demo.bookingTypes[0], employeeIds: [employee.id], fields: [] };
      const context = { now, actor: "staff" as const };
      await executeCommand("org", { type: "saveEmployee", employee }, { now, actor: "system" });
      await executeCommand("org", { type: "saveBookingType", bookingType: type }, context);
      const state = await readCompany("org");
      const slots = getAvailability(
        state,
        type.id,
        new Date(now + 86400000).toISOString(),
        new Date(now + 7 * 86400000).toISOString(),
        now,
      );
      expect(slots.length).toBeGreaterThan(0);
      const results = await Promise.allSettled(
        ["member-a", "member-b"].map((memberId) =>
          executeCommand(
            "org",
            {
              type: "createBooking",
              bookingTypeId: type.id,
              start: slots[0].start,
              memberId,
              answers: {},
              idempotencyKey: memberId,
            },
            { now, actor: "member" },
          ),
        ),
      );
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      f.reopen();
      const saved = await readCompany("org");
      expect(saved.bookings).toHaveLength(1);
      expect(saved.deliveries.some((d) => d.status === "pending")).toBe(true);
      await f.env.COMPANIES.getByName("org").fetch(new Request("https://company.internal/drain"));
      f.reopen();
      const failed = (await readCompany("org")).deliveries.find((d) => d.kind === "calendar")!;
      expect(failed.status).toBe("failed");
      expect(failed.attempts).toBe(1);
      expect(Date.parse(failed.nextAttemptAt)).toBeGreaterThan(Date.now());
      expect((await readCompany("org")).bookings).toHaveLength(1);
    });
  } finally {
    f.close();
  }
});
test("DO commands serialize and persist across object recreation even when queue fails; revoked keys fail authoritative verification", async () => {
  const f = fixture();
  try {
    await withRuntime(f.env, async () => {
      const context = { actor: "staff" as const, now: Date.now() };
      const hash = await digest("api-secret");
      await executeCommand(
        "org",
        {
          type: "addApiCredential",
          credential: {
            id: "key",
            hash,
            prefix: "dibs",
            name: "Test",
            createdAt: new Date().toISOString(),
            revokedAt: null,
          },
        },
        context,
      );
      const before = (await readCompany("org")).revision;
      await Promise.all(
        Array.from({ length: 10 }, (_, n) =>
          executeCommand(
            "org",
            { type: "saveCompany", name: `Org ${n}`, timeZone: "UTC" },
            context,
          ),
        ),
      );
      expect((await readCompany("org")).revision).toBe(before + 10);
      expect(await authenticateApiKey("api-secret")).toBe("org");
      f.reopen();
      expect((await readCompany("org")).name).toBe("Org 9");
      await executeCommand("org", { type: "revokeApiCredential", credentialId: "key" }, context);
      expect(await authenticateApiKey("api-secret")).toBeNull();
      expect(f.alarm).toHaveBeenCalled();
    });
  } finally {
    f.close();
  }
});
test("reassignment before first create coalesces old writes, then cancellation removes only the latest event", async () => {
  const f = fixture();
  const graph = vi
    .fn<typeof fetch>()
    .mockImplementation(async (_url, options) =>
      options?.method === "DELETE"
        ? new Response(null, { status: 204 })
        : Response.json({ id: "new-event" }),
    );
  vi.stubGlobal("fetch", graph);
  try {
    await withRuntime(f.env, async () => {
      const now = Date.now();
      const demo = createDemoCompany(now);
      const context = { now, actor: "system" as const };
      for (const employee of demo.employees.slice(0, 2)) {
        await executeCommand(
          "org",
          { type: "saveEmployee", employee: { ...employee, exceptions: [] } },
          context,
        );
        await executeCommand(
          "org",
          {
            type: "connectCalendar",
            connection: {
              employeeId: employee.id,
              microsoftUserId: employee.id,
              accessToken: "test",
              refreshToken: "test",
              expiresAt: now + 3600000,
            },
          },
          context,
        );
        await executeCommand(
          "org",
          { type: "calendarRefresh", employeeId: employee.id, busy: [] },
          context,
        );
      }
      const type = {
        ...demo.bookingTypes[0],
        employeeIds: demo.employees.slice(0, 2).map((e) => e.id),
        fields: [],
      };
      await executeCommand("org", { type: "saveBookingType", bookingType: type }, context);
      const slots = getAvailability(
        await readCompany("org"),
        type.id,
        new Date(now + 86400000).toISOString(),
        new Date(now + 7 * 86400000).toISOString(),
        now,
      );
      const created = await executeCommand(
        "org",
        {
          type: "createBooking",
          bookingTypeId: type.id,
          start: slots[0].start,
          memberId: "member",
          answers: {},
          idempotencyKey: "create",
        },
        context,
      );
      const booking = created.bookings[0];
      const nextEmployee = type.employeeIds.find((id) => id !== booking.employeeId)!;
      await executeCommand(
        "org",
        { type: "reassignBooking", bookingId: booking.id, employeeId: nextEmployee },
        context,
      );
      await f.env.COMPANIES.getByName("org").fetch(new Request("https://company.internal/drain"));
      expect(graph.mock.calls).toHaveLength(1);
      expect(graph.mock.calls[0][0]).toBe(
        `https://graph.microsoft.com/v1.0/users/${nextEmployee}/events`,
      );
      expect((await readCompany("org")).bookings[0].outlookEventId).toBe("new-event");
      await executeCommand("org", { type: "cancelBooking", bookingId: booking.id }, context);
      await f.env.COMPANIES.getByName("org").fetch(new Request("https://company.internal/drain"));
      expect(graph.mock.calls[1][0]).toBe(
        `https://graph.microsoft.com/v1.0/users/${nextEmployee}/events/new-event`,
      );
      expect(graph.mock.calls[1][1]?.method).toBe("DELETE");
    });
  } finally {
    vi.unstubAllGlobals();
    f.close();
  }
});

// Model Graph's transaction deduplication and mailbox ownership, including acceptance
// before a lost response. Assertions below inspect remote state, not call counts alone.
function graphService() {
  const events = new Map<string, { employeeId: string; body: Record<string, unknown> }>();
  const transactions = new Map<string, string>();
  const creates: string[] = [];
  let afterCreate: (() => Promise<void>) | undefined;
  const fetcher = vi.fn<typeof fetch>(async (url, options) => {
    const path = new URL(url instanceof Request ? url.url : url).pathname;
    const match = path.match(/^\/v1\.0\/users\/([^/]+)\/events(?:\/([^/]+))?$/);
    if (!match) throw new Error(`Unexpected Graph request: ${path}`);
    const [, employeeId, eventId] = match;
    if (options?.method === "DELETE") {
      expect(events.get(eventId!)?.employeeId).toBe(employeeId);
      events.delete(eventId!);
      return new Response(null, { status: 204 });
    }
    if (typeof options?.body !== "string") throw new Error("Expected JSON Graph body");
    const body = JSON.parse(options.body) as Record<string, unknown>;
    if (options?.method === "PATCH") {
      expect(events.get(eventId!)?.employeeId).toBe(employeeId);
      events.set(eventId!, { employeeId, body });
      return Response.json({ id: eventId });
    }
    expect(options?.method).toBe("POST");
    expect(typeof body.transactionId).toBe("string");
    const transaction = String(body.transactionId);
    creates.push(transaction);
    const id = transactions.get(transaction) ?? `event-${transactions.size + 1}`;
    transactions.set(transaction, id);
    events.set(id, { employeeId, body });
    const hook = afterCreate;
    afterCreate = undefined;
    await hook?.();
    return Response.json({ id });
  });
  return {
    events,
    creates,
    fetcher,
    afterCreate: (hook: () => Promise<void>) => {
      afterCreate = hook;
    },
  };
}

async function calendarBooking(f: ReturnType<typeof fixture>) {
  const now = Date.now();
  const demo = createDemoCompany(now);
  const context = { now, actor: "system" as const };
  for (const employee of demo.employees.slice(0, 2)) {
    await executeCommand(
      "org",
      { type: "saveEmployee", employee: { ...employee, exceptions: [] } },
      context,
    );
    await executeCommand(
      "org",
      {
        type: "connectCalendar",
        connection: {
          employeeId: employee.id,
          microsoftUserId: employee.id,
          accessToken: `private-access-${employee.id}`,
          refreshToken: `private-refresh-${employee.id}`,
          expiresAt: now + 3600000,
        },
      },
      context,
    );
    await executeCommand(
      "org",
      { type: "calendarRefresh", employeeId: employee.id, busy: [] },
      context,
    );
  }
  const type = {
    ...demo.bookingTypes[0],
    employeeIds: demo.employees.slice(0, 2).map((e) => e.id),
    fields: [],
  };
  await executeCommand("org", { type: "saveBookingType", bookingType: type }, context);
  const slots = getAvailability(
    await readCompany("org"),
    type.id,
    new Date(now + 86400000).toISOString(),
    new Date(now + 7 * 86400000).toISOString(),
    now,
  );
  expect(slots.length).toBeGreaterThan(1);
  const state = await executeCommand(
    "org",
    {
      type: "createBooking",
      bookingTypeId: type.id,
      start: slots[0].start,
      memberId: "member",
      answers: {},
      idempotencyKey: "regression",
    },
    context,
  );
  return {
    booking: state.bookings[0],
    context,
    slots,
    employees: type.employeeIds,
    drain: () =>
      f.env.COMPANIES.getByName("org").fetch(new Request("https://company.internal/drain")),
  };
}

test("lost Graph create response followed by reassignment recovers one event with stable transaction identity", async () => {
  const f = fixture();
  const graph = graphService();
  vi.stubGlobal("fetch", graph.fetcher);
  try {
    await withRuntime(f.env, async () => {
      const { booking, context, employees, drain } = await calendarBooking(f);
      graph.afterCreate(async () => {
        throw new Error("response lost after remote acceptance");
      });
      await drain();
      expect(graph.events.size).toBe(1);
      expect((await readCompany("org")).deliveries.find((d) => d.kind === "calendar")?.status).toBe(
        "failed",
      );
      const nextEmployee = employees.find((id) => id !== booking.employeeId)!;
      await executeCommand(
        "org",
        { type: "reassignBooking", bookingId: booking.id, employeeId: nextEmployee },
        context,
      );
      f.reopen();
      vi.spyOn(Date, "now").mockReturnValue(context.now + 31000);
      await drain();
      expect(graph.creates[1]).toBe(graph.creates[0]);
      expect(graph.creates[2]).not.toBe(graph.creates[0]);
      expect([...graph.events.values()].map((e) => e.employeeId)).toEqual([nextEmployee]);
      const canonical = (await readCompany("org")).bookings[0];
      expect(canonical.employeeId).toBe(nextEmployee);
      expect(canonical.syncStatus).toBe("synced");
      expect([...graph.events.keys()]).toEqual([canonical.outlookEventId]);
    });
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    f.close();
  }
});

test.each(["cancel", "reschedule"] as const)(
  "%s during awaiting Graph create preserves newer canonical state and converges",
  async (mutation) => {
    const f = fixture();
    const graph = graphService();
    vi.stubGlobal("fetch", graph.fetcher);
    try {
      await withRuntime(f.env, async () => {
        const { booking, context, slots, drain } = await calendarBooking(f);
        let release!: () => void;
        let accepted!: () => void;
        const started = new Promise<void>((resolve) => {
          accepted = resolve;
        });
        const pending = new Promise<void>((resolve) => {
          release = resolve;
        });
        graph.afterCreate(async () => {
          accepted();
          await pending;
        });
        const draining = drain();
        await started;
        const updated = await executeCommand(
          "org",
          mutation === "cancel"
            ? { type: "cancelBooking", bookingId: booking.id }
            : { type: "rescheduleBooking", bookingId: booking.id, start: slots[1].start },
          context,
        );
        const newer = updated.bookings[0];
        release();
        await draining;
        const stale = (await readCompany("org")).bookings[0];
        expect(stale.version).toBe(newer.version);
        expect(stale.status).toBe(newer.status);
        expect(stale.start).toBe(newer.start);
        expect(stale.syncStatus).toBe("pending");
        expect(stale.outlookEventId).toBe(newer.outlookEventId);
        f.reopen();
        await drain();
        const final = (await readCompany("org")).bookings[0];
        expect(final.syncStatus).toBe("synced");
        expect(final.version).toBe(newer.version);
        if (mutation === "cancel") expect(graph.events.size).toBe(0);
        else {
          expect(graph.events.size).toBe(1);
          expect(graph.events.get(final.outlookEventId!)?.body.start).toEqual({
            dateTime: newer.start,
            timeZone: "UTC",
          });
        }
      });
    } finally {
      vi.unstubAllGlobals();
      f.close();
    }
  },
);

test("SQLite stores no plaintext integration secrets and reopening preserves authenticated delivery", async () => {
  const f = fixture();
  const graph = graphService();
  vi.stubGlobal("fetch", graph.fetcher);
  try {
    await withRuntime(f.env, async () => {
      const { context, drain } = await calendarBooking(f);
      const secret = "private-webhook-signing-secret";
      await executeCommand(
        "org",
        { type: "saveWebhook", url: "https://hooks.example.test/dibs", secret },
        context,
      );
      const persisted = f.persisted();
      for (const value of [
        secret,
        ...["alex", "sam"].flatMap((id) => [`private-access-${id}`, `private-refresh-${id}`]),
      ])
        expect(persisted).not.toContain(value);
      f.reopen();
      const reopened = await readCompany("org");
      expect(reopened.webhook?.secret).toBe(secret);
      expect(reopened.calendarConnections[0].refreshToken).toBe("private-refresh-alex");
      await drain();
      expect((await readCompany("org")).bookings[0].syncStatus).toBe("synced");
      expect(new Headers(graph.fetcher.mock.calls[0][1]?.headers).get("authorization")).toMatch(
        /^Bearer private-access-/,
      );
      f.env.WEBHOOK_ALLOWED_HOSTS = "hooks.example.test";
      const received: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>(async (url, options) => {
          const target = url instanceof Request ? url.url : new URL(url).href;
          if (target !== "https://hooks.example.test/dibs") return graph.fetcher(url, options);
          const headers = new Headers(options?.headers);
          if (typeof options?.body !== "string") throw new Error("Expected webhook JSON");
          const expected = await signPayload(
            secret,
            `${headers.get("x-dibs-timestamp")}.${options.body}`,
          );
          expect(headers.get("x-dibs-signature")).toBe(`v1=${expected}`);
          received.push(options.body);
          return new Response(null, { status: 204 });
        }),
      );
      await executeCommand(
        "org",
        { type: "cancelBooking", bookingId: reopened.bookings[0].id },
        context,
      );
      f.reopen();
      await drain();
      expect(received).toHaveLength(1);
      for (const connection of reopened.calendarConnections) {
        expect(f.persisted()).not.toContain(connection.accessToken);
        expect(f.persisted()).not.toContain(connection.refreshToken);
      }
      expect(f.persisted()).not.toContain(secret);
    });
  } finally {
    vi.unstubAllGlobals();
    f.close();
  }
});
