import start from "@tanstack/react-start/server-entry";
import { applyCommand, createCompany } from "./server/booking";
import type { CompanyCommand, CompanyState, CommandContext } from "./shared/contracts";
import type { ObjectState, RuntimeEnv } from "./server/cloudflare-types";
import { withCompany, withRuntime } from "./server/repository";
import { seal, unseal } from "./server/security";
import {
  deliverCalendar,
  deliverWebhook,
  refreshCalendars,
  type EventMapping,
} from "./server/integrations";

// Fetch-only Durable Object does not import cloudflare:workers, so plain Vite remains credential-free.
export class CompanyObject {
  private draining: Promise<void> | undefined;
  constructor(
    private ctx: ObjectState,
    private env: RuntimeEnv,
  ) {
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS company (singleton INTEGER PRIMARY KEY CHECK(singleton=1), state TEXT NOT NULL)",
    );
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS event_mapping (booking_id TEXT PRIMARY KEY, employeeId TEXT NOT NULL, eventId TEXT NOT NULL)",
    );
  }
  private read(): CompanyState | undefined {
    const row = Array.from(
      this.ctx.storage.sql.exec<{ state: string }>("SELECT state FROM company WHERE singleton=1"),
    )[0];
    if (!row) return undefined;
    const state = JSON.parse(row.state) as CompanyState;
    const open = (value: string, purpose: string) => {
      const result = unseal<string>(
        value,
        this.env.WORKOS_COOKIE_PASSWORD ?? "",
        `${state.id}:${purpose}`,
      );
      if (typeof result !== "string")
        throw new Error("Stored integration credentials could not be decrypted");
      return result;
    };
    for (const connection of state.calendarConnections) {
      connection.accessToken = open(connection.accessToken, `${connection.employeeId}:access`);
      connection.refreshToken = open(connection.refreshToken, `${connection.employeeId}:refresh`);
    }
    if (state.webhook) state.webhook.secret = open(state.webhook.secret, "webhook");
    return state;
  }
  private save(state: CompanyState): void {
    const stored = structuredClone(state);
    const protect = (value: string, purpose: string) =>
      seal(value, this.env.WORKOS_COOKIE_PASSWORD ?? "", `${state.id}:${purpose}`);
    for (const connection of stored.calendarConnections) {
      connection.accessToken = protect(connection.accessToken, `${connection.employeeId}:access`);
      connection.refreshToken = protect(
        connection.refreshToken,
        `${connection.employeeId}:refresh`,
      );
    }
    if (stored.webhook) stored.webhook.secret = protect(stored.webhook.secret, "webhook");
    this.ctx.storage.sql.exec(
      "INSERT INTO company VALUES(1, ?) ON CONFLICT(singleton) DO UPDATE SET state=excluded.state",
      JSON.stringify(stored),
    );
  }
  private async armRecovery(): Promise<void> {
    const deliveries = this.read()?.deliveries ?? [];
    const due = deliveries
      .filter(
        (d) =>
          d.status !== "delivered" &&
          !deliveries.some(
            (older) =>
              older.kind === d.kind &&
              older.bookingId === d.bookingId &&
              older.bookingVersion < d.bookingVersion &&
              older.status !== "delivered",
          ),
      )
      .map((d) => Date.parse(d.nextAttemptAt));
    const target = Math.max(Date.now() + 1000, Math.min(Date.now() + 5 * 60000, ...due));
    const existing = await this.ctx.storage.getAlarm();
    if (existing === null || existing > target) await this.ctx.storage.setAlarm(target);
  }
  async fetch(request: Request): Promise<Response> {
    return withRuntime(this.env, async () => {
      if (new URL(request.url).pathname === "/drain") {
        await this.drain();
        return new Response("ok");
      }
      const id = request.headers.get("x-company-id");
      if (!id) return new Response("Missing company id", { status: 400 });
      const input =
        request.method === "POST"
          ? ((await request.json()) as { command: CompanyCommand; context: CommandContext })
          : undefined;
      // Persist recovery before accepting a command. Reads never postpone an existing alarm.
      await this.armRecovery();
      let state: CompanyState;
      try {
        state = this.ctx.storage.transactionSync(() => {
          const current = this.read() ?? createCompany(id);
          if (current.id !== id) throw new Error("Company identity mismatch");
          const next = input ? applyCommand(current, input.command, input.context) : current;
          this.save(next);
          return next;
        });
      } catch (error) {
        const status = error instanceof Error && "status" in error ? Number(error.status) : 400;
        return new Response(error instanceof Error ? error.message : "Invalid command", { status });
      }
      try {
        await this.index(state);
      } catch {
        if (input?.command.type === "addApiCredential")
          return new Response(
            "Credential persisted but authentication index unavailable. Retry before using the key.",
            { status: 503 },
          );
        /* Alarm rebuilds index. Authentication still verifies DO revocation. */
      }
      if (input) {
        await this.armRecovery();
        try {
          await this.env.DELIVERIES?.send({ companyId: id });
        } catch {
          /* Alarm owns recovery. */
        }
      }
      return Response.json(state);
    });
  }
  private async index(state: CompanyState): Promise<void> {
    await this.env.REGISTRY.prepare(
      "INSERT INTO companies(id) VALUES(?) ON CONFLICT(id) DO NOTHING",
    )
      .bind(state.id)
      .run();
    for (const credential of state.apiCredentials) {
      if (!credential.revokedAt)
        await this.env.REGISTRY.prepare(
          "INSERT INTO api_keys(digest,company_id) VALUES(?,?) ON CONFLICT(digest) DO NOTHING",
        )
          .bind(credential.hash, state.id)
          .run();
    }
  }
  async alarm(): Promise<void> {
    await withRuntime(this.env, () => this.drain());
  }
  private drain(): Promise<void> {
    if (this.draining) return this.draining;
    const id = this.read()?.id;
    if (!id) return Promise.resolve();
    this.draining = withCompany(
      {
        id,
        read: () => this.read()!,
        command: (command, context) =>
          this.ctx.storage.transactionSync(() => {
            const next = applyCommand(this.read()!, command, context);
            this.save(next);
            return next;
          }),
      },
      () => this.deliver(),
    ).finally(() => {
      this.draining = undefined;
    });
    return this.draining;
  }
  private async deliver(): Promise<void> {
    const initial = this.read();
    if (!initial) return;
    await this.armRecovery();
    try {
      await this.index(initial);
    } catch {
      /* Retry next alarm. */
    }
    try {
      await refreshCalendars(initial);
    } catch {
      /* Stale calendars fail closed in the booking engine. */
    }
    for (const delivery of this.read()?.deliveries ?? []) {
      if (delivery.status === "delivered" || Date.parse(delivery.nextAttemptAt) > Date.now())
        continue;
      const state = this.read()!;
      const canonical = state.bookings.find((b) => b.id === delivery.bookingId);
      if (
        delivery.kind === "calendar" &&
        delivery.payload.status !== "cancelled" &&
        canonical &&
        canonical.version > delivery.bookingVersion &&
        (delivery.attempts === 0 ||
          Array.from(
            this.ctx.storage.sql.exec(
              "SELECT eventId FROM event_mapping WHERE booking_id=?",
              delivery.bookingId,
            ),
          ).length > 0)
      ) {
        this.save(
          applyCommand(
            state,
            { type: "deliveryResult", deliveryId: delivery.id, success: true },
            { now: Date.now(), actor: "system" },
          ),
        );
        continue;
      }
      const older = state.deliveries.some(
        (d) =>
          d.kind === delivery.kind &&
          d.bookingId === delivery.bookingId &&
          d.bookingVersion < delivery.bookingVersion &&
          d.status !== "delivered",
      );
      if (older) continue;
      let outlookEventId: string | undefined;
      let error: string | undefined;
      try {
        if (delivery.kind === "webhook") await deliverWebhook(state, delivery);
        else {
          const mapping = Array.from(
            this.ctx.storage.sql.exec<EventMapping>(
              "SELECT employeeId,eventId FROM event_mapping WHERE booking_id=?",
              delivery.bookingId,
            ),
          )[0];
          outlookEventId = await deliverCalendar(state, delivery, mapping);
        }
      } catch (cause) {
        error = cause instanceof Error ? cause.message : "Delivery failed";
      }
      // Network calls never hold the SQLite transaction; merge results into current authoritative state.
      this.ctx.storage.transactionSync(() => {
        const current = this.read()!;
        if (!error && delivery.kind === "calendar") {
          if (outlookEventId)
            this.ctx.storage.sql.exec(
              "INSERT INTO event_mapping VALUES(?,?,?) ON CONFLICT(booking_id) DO UPDATE SET employeeId=excluded.employeeId,eventId=excluded.eventId",
              delivery.bookingId,
              delivery.payload.employeeId,
              outlookEventId,
            );
          else
            this.ctx.storage.sql.exec(
              "DELETE FROM event_mapping WHERE booking_id=? AND employeeId=?",
              delivery.bookingId,
              delivery.payload.employeeId,
            );
        }
        this.save(
          applyCommand(
            current,
            {
              type: "deliveryResult",
              deliveryId: delivery.id,
              success: !error,
              error,
              outlookEventId,
            },
            { now: Date.now(), actor: "system" },
          ),
        );
      });
    }
    await this.armRecovery();
  }
}

interface QueueBatch {
  messages: { body: { companyId: string }; ack(): void; retry(): void }[];
}
async function drainCompany(env: RuntimeEnv, id: string): Promise<void> {
  const response = await env.COMPANIES.getByName(id).fetch(
    new Request("https://company.internal/drain"),
  );
  if (!response.ok) throw new Error("Company delivery drain failed");
}
export default {
  async fetch(request: Request, env: RuntimeEnv): Promise<Response> {
    return withRuntime(env, () => start.fetch(request));
  },
  async queue(batch: QueueBatch, env: RuntimeEnv): Promise<void> {
    for (const message of batch.messages) {
      try {
        await withRuntime(env, () => drainCompany(env, message.body.companyId));
        message.ack();
      } catch {
        message.retry();
      }
    }
  },
  async scheduled(_event: unknown, env: RuntimeEnv): Promise<void> {
    const rows = await env.REGISTRY.prepare("SELECT id FROM companies").all<{ id: string }>();
    for (const row of rows.results) await withRuntime(env, () => drainCompany(env, row.id));
  },
};
