export interface BookingField {
  key: string;
  label: string;
  type: "text" | "textarea" | "select" | "attachment";
  required: boolean;
  options?: string[];
}

export interface BookingType {
  id: string;
  name: string;
  description: string;
  durationMinutes: number;
  bufferBeforeMinutes: number;
  bufferAfterMinutes: number;
  minimumNoticeHours: number;
  maximumAdvanceDays: number;
  cancellationNoticeHours: number;
  slotIntervalMinutes: number;
  employeeIds: string[];
  fields: BookingField[];
  subjectTemplate: string;
  descriptionTemplate: string;
  active: boolean;
}

export interface WorkingHours {
  day: number;
  start: string;
  end: string;
}

export interface AvailabilityException {
  id: string;
  start: string;
  end: string;
  reason: string;
}

export interface BusyPeriod {
  id: string;
  start: string;
  end: string;
  bookingId?: string;
}

export interface Employee {
  id: string;
  name: string;
  email: string;
  timeZone: string;
  workingHours: WorkingHours[];
  exceptions: AvailabilityException[];
  calendar: {
    status: "disconnected" | "connected" | "error" | "demo";
    lastSyncedAt: string | null;
    busy: BusyPeriod[];
  };
  active: boolean;
}

export interface Booking {
  id: string;
  bookingTypeId: string;
  employeeId: string;
  memberId: string;
  memberName?: string;
  start: string;
  end: string;
  answers: Record<string, string>;
  status: "confirmed" | "cancelled";
  syncStatus: "pending" | "synced" | "error";
  outlookEventId?: string;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export interface Conflict {
  id: string;
  bookingId: string;
  reason: string;
  createdAt: string;
  resolvedAt: string | null;
}

export interface Delivery {
  id: string;
  kind: "calendar" | "webhook";
  bookingId: string;
  event: "booking.created" | "booking.rescheduled" | "booking.cancelled" | "booking.reassigned";
  bookingVersion: number;
  payload: Booking;
  status: "pending" | "delivered" | "failed";
  attempts: number;
  nextAttemptAt: string;
  lastError: string | null;
  createdAt: string;
}

export interface CalendarConnection {
  employeeId: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  microsoftUserId: string;
  subscriptionId?: string;
  subscriptionExpiresAt?: string;
  clientState?: string;
  deltaLink?: string;
}

export interface ApiCredential {
  id: string;
  name: string;
  prefix: string;
  hash: string;
  createdAt: string;
  revokedAt: string | null;
}

export interface CompanyState {
  id: string;
  name: string;
  timeZone: string;
  revision: number;
  bookingTypes: BookingType[];
  employees: Employee[];
  bookings: Booking[];
  conflicts: Conflict[];
  deliveries: Delivery[];
  idempotency: Record<string, { fingerprint: string; bookingId: string }>;
  apiCredentials: ApiCredential[];
  webhook: { url: string; secret: string } | null;
  calendarConnections: CalendarConnection[];
}

export interface StaffSession {
  userId: string;
  organizationId: string;
  name: string;
  email: string;
  role: "admin" | "staff";
  demo: boolean;
}

export interface DashboardSnapshot {
  company: { id: string; name: string; timeZone: string };
  staff: StaffSession;
  bookingTypes: BookingType[];
  employees: Employee[];
  bookings: Booking[];
  conflicts: Conflict[];
  deliveries: Omit<Delivery, "payload">[];
  apiCredentials: Omit<ApiCredential, "hash">[];
  webhook: { url: string; configured: boolean } | null;
  outlookConfigured: boolean;
}

export type CompanyCommand =
  | { type: "saveBookingType"; bookingType: BookingType }
  | { type: "saveEmployee"; employee: Employee }
  | { type: "saveCompany"; name: string; timeZone: string }
  | {
      type: "createBooking";
      bookingTypeId: string;
      start: string;
      memberId: string;
      memberName?: string;
      answers: Record<string, string>;
      idempotencyKey: string;
    }
  | { type: "cancelBooking"; bookingId: string }
  | { type: "rescheduleBooking"; bookingId: string; start: string }
  | { type: "reassignBooking"; bookingId: string; employeeId: string }
  | { type: "resolveConflict"; conflictId: string }
  | { type: "saveWebhook"; url: string; secret: string }
  | { type: "addApiCredential"; credential: ApiCredential }
  | { type: "revokeApiCredential"; credentialId: string }
  | { type: "retryDelivery"; deliveryId: string }
  | { type: "connectCalendar"; connection: CalendarConnection }
  | { type: "disconnectCalendar"; employeeId: string }
  | {
      type: "calendarRefresh";
      employeeId: string;
      busy: BusyPeriod[];
      connection?: CalendarConnection;
    }
  | { type: "calendarError"; employeeId: string }
  | { type: "invalidateCalendar"; employeeId: string }
  | {
      type: "calendarChange";
      bookingId: string;
      expectedVersion?: number;
      start?: string;
      end?: string;
      cancelled?: boolean;
    }
  | {
      type: "deliveryResult";
      deliveryId: string;
      success: boolean;
      error?: string;
      outlookEventId?: string;
    };

export interface CommandContext {
  now: number;
  actor: "staff" | "member" | "system";
}

export interface AvailableSlot {
  start: string;
  end: string;
  capacity: number;
}
