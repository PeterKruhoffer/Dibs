import { Clock, Effect } from "effect";

export const readStatus = Effect.map(Clock.currentTimeMillis, (now) => ({
  service: "dibs" as const,
  status: "ok" as const,
  checkedAt: new Date(now).toISOString(),
}));
