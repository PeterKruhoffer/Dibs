import { createFileRoute } from "@tanstack/react-router";
import { serve } from "../server/api";

export const Route = createFileRoute("/api/$")({
  server: {
    handlers: { GET: ({ request }) => serve(request), POST: ({ request }) => serve(request) },
  },
});
