import { createHmac } from "node:crypto";
import { expect, test, vi } from "vite-plus/test";
import {
  deliverCalendar,
  deliverWebhook,
  retryDelay,
  validateWebhookUrl,
} from "../src/server/integrations";
import { createCompany } from "../src/server/booking";
import type { Delivery } from "../src/shared/contracts";

const delivery: Delivery = {
  id: "event-1",
  kind: "webhook",
  bookingId: "booking-1",
  event: "booking.created",
  bookingVersion: 1,
  payload: {
    id: "booking-1",
    bookingTypeId: "type",
    employeeId: "employee",
    memberId: "member",
    start: "2026-10-15T10:00:00Z",
    end: "2026-10-15T11:00:00Z",
    answers: {},
    status: "confirmed",
    syncStatus: "pending",
    createdAt: "2026-10-14T10:00:00Z",
    updatedAt: "2026-10-14T10:00:00Z",
    version: 1,
  },
  status: "pending",
  attempts: 0,
  nextAttemptAt: "2026-10-14T10:00:00Z",
  lastError: null,
  createdAt: "2026-10-14T10:00:00Z",
};
test("webhook signs exact timestamp and versioned body, with stable event ID and no redirects", async () => {
  const state = createCompany("org");
  state.webhook = { url: "https://8.8.8.8/hook", secret: "test-secret" };
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
  await deliverWebhook(state, delivery, fetcher, "8.8.8.8");
  await deliverWebhook(state, delivery, fetcher, "8.8.8.8");
  const options = fetcher.mock.calls[0][1]!;
  const headers = new Headers(options.headers);
  const body = options.body as string;
  expect(headers.get("x-dibs-signature")).toBe(
    `v1=${createHmac("sha256", "test-secret")
      .update(`${headers.get("x-dibs-timestamp")}.${body}`)
      .digest("hex")}`,
  );
  expect(JSON.parse(body)).toMatchObject({ version: 1, id: "event-1", companyId: "org" });
  expect(options.redirect).toBe("error");
  expect(new Headers(fetcher.mock.calls[1][1]!.headers).get("x-dibs-event-id")).toBe("event-1");
});
test("delivery failures propagate for durable retry and delay caps at one hour", async () => {
  const state = createCompany("org");
  state.webhook = { url: "https://8.8.8.8/hook", secret: "test-secret" };
  await expect(
    deliverWebhook(
      state,
      delivery,
      vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 503 })),
      "8.8.8.8",
    ),
  ).rejects.toThrow("503");
  await expect(
    deliverWebhook(
      state,
      delivery,
      vi.fn<typeof fetch>().mockRejectedValue(new Error("offline")),
      "8.8.8.8",
    ),
  ).rejects.toThrow("offline");
  expect(retryDelay(100)).toBe(3600000);
});
test("webhooks reject private and non-HTTPS endpoints", async () => {
  for (const url of [
    "http://8.8.8.8/",
    "https://127.0.0.1/",
    "https://10.0.0.1/",
    "https://[::1]/",
    "https://[::ffff:127.0.0.1]/",
    "https://8.8.8.8:444/",
    "https://user:pass@8.8.8.8/",
  ])
    await expect(validateWebhookUrl(url, "8.8.8.8")).rejects.toThrow();
});
test("webhook hosts require exact operator approval", async () => {
  await expect(validateWebhookUrl("https://evil.example", "example")).rejects.toThrow(
    "operator-approved",
  );
  expect((await validateWebhookUrl("https://hooks.example/path", "hooks.example")).hostname).toBe(
    "hooks.example",
  );
});
test("old employee cancellation never deletes the new employee event or canonical fallback", async () => {
  const state = createCompany("org");
  state.bookings = [
    { ...delivery.payload, employeeId: "new", outlookEventId: "new-event", version: 2 },
  ];
  const cancel = {
    ...delivery,
    kind: "calendar" as const,
    payload: { ...delivery.payload, status: "cancelled" as const },
  };
  const fetcher = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetcher);
  try {
    await deliverCalendar(state, cancel, { employeeId: "new", eventId: "new-event" });
    await deliverCalendar(state, cancel);
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});
test("cancellation deletes only the persistent event mapped to that employee", async () => {
  const state = createCompany("org");
  state.calendarConnections = [
    {
      employeeId: "employee",
      microsoftUserId: "ms-user",
      accessToken: "test",
      refreshToken: "test",
      expiresAt: Date.now() + 3600000,
    },
  ];
  const cancel = {
    ...delivery,
    kind: "calendar" as const,
    payload: { ...delivery.payload, status: "cancelled" as const },
  };
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetcher);
  try {
    await deliverCalendar(state, cancel, { employeeId: "employee", eventId: "old-event" });
    expect(fetcher.mock.calls[0][0]).toBe(
      "https://graph.microsoft.com/v1.0/users/ms-user/events/old-event",
    );
    expect(fetcher.mock.calls[0][1]?.method).toBe("DELETE");
  } finally {
    vi.unstubAllGlobals();
  }
});
