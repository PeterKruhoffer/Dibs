import { createFileRoute } from "@tanstack/react-router";
import { Effect } from "effect";
import { readStatus } from "../server/status";

export const Route = createFileRoute("/api/health")({
  server: {
    handlers: {
      GET: async () =>
        Response.json(await Effect.runPromise(readStatus), {
          headers: { "Cache-Control": "no-store" },
        }),
    },
  },
});
