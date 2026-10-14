import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef, useState, type ReactNode, type FormEvent } from "react";
import type {
  AvailableSlot,
  BookingType,
  CompanyCommand,
  DashboardSnapshot,
  Employee,
} from "../shared/contracts";

export const Route = createFileRoute("/")({ component: Home });
type Page =
  | "Bookings"
  | "Conflicts"
  | "Booking types"
  | "Team & schedules"
  | "Integrations"
  | "Settings";
const pages: Page[] = [
  "Bookings",
  "Conflicts",
  "Booking types",
  "Team & schedules",
  "Integrations",
  "Settings",
];
const date = (value: string) =>
  new Date(value).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
function formText(form: FormData, key: string) {
  const value = form.get(key);
  return typeof value === "string" ? value : "";
}
async function request<T>(url: string, body?: unknown): Promise<T> {
  const response = await fetch(
    url,
    body === undefined
      ? undefined
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
  );
  const result = await response.json();
  if (!response.ok)
    throw new Error(
      response.status === 401
        ? "SIGNED_OUT"
        : result.code === "conflict_unresolved"
          ? "Repair availability or reassign, reschedule, or cancel the booking before resolving this conflict."
          : result.error || `Request failed (${response.status})`,
    );
  return result as T;
}
function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
    </label>
  );
}
function Modal({
  title,
  close,
  children,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
    >
      <header>
        <h2>{title}</h2>
        <button aria-label="Close dialog" onClick={close}>
          ✕
        </button>
      </header>
      {children}
    </dialog>
  );
}
function Home() {
  const [data, setData] = useState<DashboardSnapshot | null>(null);
  const [signedOut, setSignedOut] = useState(false);
  const [page, setPage] = useState<Page>("Bookings");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("all");
  const [selected, setSelected] = useState<string | null>(null);
  const [editor, setEditor] = useState<BookingType | Employee | "new" | null>(null);
  const [token, setToken] = useState("");
  const [moveStart, setMoveStart] = useState("");
  async function refresh() {
    setError("");
    try {
      setData(await request<DashboardSnapshot>("/api/staff/snapshot"));
    } catch (e) {
      if ((e as Error).message === "SIGNED_OUT") setSignedOut(true);
      else setError((e as Error).message);
    }
  }
  useEffect(() => {
    void refresh();
    setSelected(new URLSearchParams(window.location.search).get("booking"));
  }, []);
  async function run(action: () => Promise<DashboardSnapshot>, close = false) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      setData(await action());
      setNotice("Changes saved.");
      if (close) setEditor(null);
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  }
  const command = (value: CompanyCommand, close = false) =>
    run(() => request("/api/staff/commands", value), close);
  if (signedOut)
    return (
      <main className="landing">
        <a className="wordmark" href="/">
          dibs<span>.</span>
        </a>
        <p className="eyebrow">A little less back and forth</p>
        <h1>
          Good days start
          <br />
          with a clear calendar.
        </h1>
        <p>Bookings, people, and schedules. One calm place to keep it all together.</p>
        <a className="primary button" href="/auth/login">
          Sign in with AuthKit ↗
        </a>
        <small>Secure access for your organization’s staff.</small>
      </main>
    );
  if (!data)
    return (
      <main className="landing">
        <div className="wordmark">dibs.</div>
        <h1>Your day, organized.</h1>
        {error ? (
          <>
            <p role="alert">{error}</p>
            <button onClick={refresh}>Try again</button>
          </>
        ) : (
          <p role="status">Loading your workspace…</p>
        )}
      </main>
    );
  const admin = data.staff.role === "admin";
  const conflicts = data.conflicts.filter((c) => !c.resolvedAt);
  const booking = data.bookings.find((b) => b.id === selected);
  const employeeName = (id: string) => data.employees.find((e) => e.id === id)?.name || id;
  const typeName = (id: string) => data.bookingTypes.find((t) => t.id === id)?.name || id;
  const bookings = data.bookings
    .filter(
      (b) =>
        (filter === "all" || b.status === filter) &&
        `${b.memberName || ""} ${b.memberId} ${typeName(b.bookingTypeId)} ${employeeName(b.employeeId)}`
          .toLowerCase()
          .includes(search.toLowerCase()),
    )
    .sort((a, b) => a.start.localeCompare(b.start));
  const confirmed = data.bookings.filter((b) => b.status === "confirmed");
  return (
    <div className="app">
      <aside className="sidebar">
        <a href="/" className="wordmark">
          dibs<span>.</span>
        </a>
        <div className="workspace">
          <span className="workspace-icon">{data.company.name.slice(0, 1)}</span>
          <div>
            <strong>{data.company.name}</strong>
            <small>Staff workspace</small>
          </div>
        </div>
        <p className="nav-label">WORKSPACE</p>
        <nav>
          {pages
            .filter((p) => admin || !["Booking types", "Settings"].includes(p))
            .map((p, i) => (
              <button
                className={page === p ? "active" : ""}
                key={p}
                onClick={() => {
                  setPage(p);
                  setSelected(null);
                  setError("");
                  setNotice("");
                }}
              >
                <span aria-hidden="true">{["▦", "◷", "▤", "♧", "↗", "⚙"][i]}</span>
                {p}
                {p === "Conflicts" && conflicts.length > 0 && (
                  <b className="count">{conflicts.length}</b>
                )}
              </button>
            ))}
        </nav>
        <div className="sidebar-bottom">
          <div className="avatar">{data.staff.name.slice(0, 1)}</div>
          <div>
            <strong>{data.staff.name}</strong>
            <small>{data.staff.role}</small>
          </div>
          {!data.staff.demo && (
            <form method="post" action="/auth/logout">
              <button aria-label="Sign out" title="Sign out">
                ↪
              </button>
            </form>
          )}
        </div>
      </aside>
      <main className="main">
        <div className="topline">
          <span>
            Workspace <span className="muted">/</span> {page}
          </span>
          <span className="badge">{data.company.timeZone}</span>
          {!data.staff.demo && (
            <form className="mobile-signout" method="post" action="/auth/logout">
              <button>Sign out</button>
            </form>
          )}
        </div>
        {data.staff.demo && (
          <div className="demo">
            <strong>Demo workspace</strong> · Local development only. Data is isolated and may reset
            or disappear. No live Outlook synchronization.
            {admin && (
              <button
                disabled={busy}
                onClick={() => {
                  if (confirm("Reset all demo data? This cannot be undone."))
                    void run(() => request("/api/staff/demo/reset", {}));
                }}
              >
                Reset demo
              </button>
            )}
          </div>
        )}
        <header className="page-heading">
          <div>
            <p className="eyebrow">A LITTLE MORE ROOM IN YOUR DAY</p>
            <h1>{page}</h1>
            <p className="muted">
              {page === "Bookings"
                ? "Your team's time, all in one place."
                : page === "Conflicts"
                  ? "Review calendar changes that need a human decision."
                  : page === "Integrations"
                    ? "Connect your calendar and keep your systems informed."
                    : "Make the workspace work for your team."}
            </p>
          </div>
          {page === "Bookings" && (
            <button className="primary" onClick={() => setEditor("new")}>
              + New booking
            </button>
          )}
          {page === "Booking types" && admin && (
            <button
              className="primary"
              onClick={() =>
                setEditor({
                  id: crypto.randomUUID(),
                  name: "",
                  description: "",
                  durationMinutes: 30,
                  bufferBeforeMinutes: 0,
                  bufferAfterMinutes: 0,
                  minimumNoticeHours: 24,
                  maximumAdvanceDays: 60,
                  cancellationNoticeHours: 24,
                  slotIntervalMinutes: 15,
                  employeeIds: [],
                  fields: [],
                  subjectTemplate: "Booking · {{memberName}}",
                  descriptionTemplate: "",
                  active: true,
                })
              }
            >
              + Booking type
            </button>
          )}
          {page === "Team & schedules" && admin && (
            <button
              className="primary"
              onClick={() =>
                setEditor({
                  id: crypto.randomUUID(),
                  name: "",
                  email: "",
                  timeZone: data.company.timeZone,
                  workingHours: [],
                  exceptions: [],
                  calendar: { status: "disconnected", lastSyncedAt: null, busy: [] },
                  active: true,
                })
              }
            >
              + Team member
            </button>
          )}
        </header>
        {error && (
          <div role="alert" className="alert">
            {error}
          </div>
        )}
        {notice && (
          <div role="status" className="notice">
            {notice}
          </div>
        )}
        {page === "Bookings" && (
          <>
            <section className="stats">
              <article>
                <span className="stat-icon">▦</span>
                <p>Confirmed bookings</p>
                <strong>{confirmed.length}</strong>
                <small>Across your workspace</small>
              </article>
              <article>
                <span className="stat-icon">◷</span>
                <p>Upcoming</p>
                <strong>{confirmed.filter((b) => new Date(b.start) > new Date()).length}</strong>
                <small>Good things ahead</small>
              </article>
              <article>
                <span className="stat-icon">♧</span>
                <p>Active team members</p>
                <strong>{data.employees.filter((e) => e.active).length}</strong>
                <small>Making time for members</small>
              </article>
              <article className={conflicts.length ? "attention" : ""}>
                <span className="stat-icon">!</span>
                <p>Needs attention</p>
                <strong>{conflicts.length}</strong>
                <button className="text-button" onClick={() => setPage("Conflicts")}>
                  View conflicts ↗
                </button>
              </article>
            </section>
            <section className="panel">
              <div className="panel-heading">
                <h2>
                  All bookings <span className="badge">{bookings.length}</span>
                </h2>
                <div className="tools">
                  <label className="search">
                    <span className="sr-only">Search bookings</span>
                    <input
                      placeholder="Search name, type, or team…"
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                    />
                  </label>
                  <label>
                    <span className="sr-only">Booking status</span>
                    <select value={filter} onChange={(e) => setFilter(e.target.value)}>
                      <option value="all">All statuses</option>
                      <option value="confirmed">Confirmed</option>
                      <option value="cancelled">Cancelled</option>
                    </select>
                  </label>
                </div>
              </div>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Member</th>
                      <th>Booking</th>
                      <th>Date & time</th>
                      <th>Team member</th>
                      <th>Status</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {bookings.map((b) => (
                      <tr key={b.id}>
                        <td>
                          <div className="person">
                            <span className="avatar">
                              {(b.memberName || b.memberId).slice(0, 1)}
                            </span>
                            <div>
                              <strong>{b.memberName || b.memberId}</strong>
                              <small>{b.memberId}</small>
                            </div>
                          </div>
                        </td>
                        <td>{typeName(b.bookingTypeId)}</td>
                        <td>
                          {date(b.start)}
                          <small>
                            {Math.round((+new Date(b.end) - +new Date(b.start)) / 60000)} minutes
                          </small>
                        </td>
                        <td>{employeeName(b.employeeId)}</td>
                        <td>
                          <span className={`badge ${b.status}`}>{b.status}</span>
                          <small>Calendar: {b.syncStatus}</small>
                        </td>
                        <td>
                          <button
                            aria-label={`View booking for ${b.memberName || b.memberId}`}
                            onClick={() => {
                              setSelected(b.id);
                              setMoveStart("");
                            }}
                          >
                            View ↗
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {!bookings.length && (
                <div className="empty">
                  <h3>No bookings here yet</h3>
                  <p>Try another search or make room for your first booking.</p>
                </div>
              )}
              <footer className="panel-footer">
                {bookings.length} bookings · Times shown in your browser's time zone
                <button onClick={refresh} disabled={busy}>
                  Refresh
                </button>
              </footer>
            </section>
          </>
        )}
        {page === "Conflicts" && (
          <section className="panel">
            {conflicts.length ? (
              conflicts.map((c) => (
                <article className="list-item" key={c.id}>
                  <div>
                    <h3>
                      {typeName(
                        data.bookings.find((b) => b.id === c.bookingId)?.bookingTypeId || "",
                      )}
                    </h3>
                    <p>{c.reason}</p>
                    <small>
                      {(() => {
                        const affected = data.bookings.find((b) => b.id === c.bookingId);
                        return affected
                          ? `${affected.memberName || affected.memberId} · ${date(affected.start)} · ${employeeName(affected.employeeId)}`
                          : c.bookingId;
                      })()}
                    </small>
                    <small>Flagged {date(c.createdAt)}</small>
                  </div>
                  <div className="actions">
                    <button onClick={() => setSelected(c.bookingId)}>Review booking</button>
                    <button
                      disabled={busy}
                      onClick={() => {
                        if (
                          confirm(
                            "Mark this conflict as resolved? This does not change the booking.",
                          )
                        )
                          void command({ type: "resolveConflict", conflictId: c.id });
                      }}
                    >
                      Mark resolved
                    </button>
                  </div>
                </article>
              ))
            ) : (
              <div className="empty">
                <span className="empty-icon">✓</span>
                <h2>All clear</h2>
                <p>No unresolved booking conflicts.</p>
              </div>
            )}
          </section>
        )}
        {page === "Booking types" && (
          <div className="cards">
            {data.bookingTypes.map((t) => (
              <article className="panel type-card" key={t.id}>
                <span className="type-icon">▤</span>
                <span className="badge">{t.active ? "Active" : "Inactive"}</span>
                <h2>{t.name}</h2>
                <p>{t.description}</p>
                <div className="type-meta">
                  {t.durationMinutes} min · {t.employeeIds.length} team members
                </div>
                <p>
                  {t.fields.length} custom fields
                  {t.fields.length ? ` · ${t.fields.map((f) => f.label).join(", ")}` : ""}
                </p>
                <button onClick={() => setEditor(structuredClone(t))}>Edit booking type ↗</button>
              </article>
            ))}
          </div>
        )}
        {page === "Team & schedules" && (
          <section className="panel">
            {data.employees.map((e) => (
              <article className="list-item" key={e.id}>
                <div className="person">
                  <span className="avatar">{e.name.slice(0, 1)}</span>
                  <div>
                    <h3>{e.name}</h3>
                    <p>{e.email}</p>
                    <small>
                      {e.timeZone} · {e.active ? "Active" : "Inactive"} · {e.workingHours.length}{" "}
                      schedule windows
                    </small>
                    <small>
                      {e.workingHours
                        .map(
                          (h) =>
                            `${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][h.day]} ${h.start}–${h.end}`,
                        )
                        .join(" · ")}
                    </small>
                    <small>
                      {e.exceptions.length} unavailable period{e.exceptions.length === 1 ? "" : "s"}{" "}
                      · Calendar: {e.calendar.status}
                    </small>
                  </div>
                </div>
                <button onClick={() => setEditor(structuredClone(e))}>Edit schedule ↗</button>
              </article>
            ))}
          </section>
        )}
        {page === "Integrations" && (
          <>
            <section className="panel integration">
              <div className="panel-heading">
                <div>
                  <p className="eyebrow">CALENDAR</p>
                  <h2>Microsoft Outlook</h2>
                </div>
                <span className="badge">
                  {data.outlookConfigured ? "Configured" : "Not configured"}
                </span>
              </div>
              {!data.outlookConfigured && (
                <p className="inset">
                  Outlook credentials are not configured on the server. Ask your administrator to
                  configure the Microsoft application before connecting. Demo calendars are not live
                  connections.
                </p>
              )}
              {data.employees.map((e) => (
                <article className="list-item" key={e.id}>
                  <div>
                    <h3>{e.name}</h3>
                    <p>
                      Calendar status: <strong>{e.calendar.status}</strong>
                    </p>
                    <small>
                      {e.calendar.lastSyncedAt
                        ? `Last synced ${date(e.calendar.lastSyncedAt)}`
                        : "No synchronization recorded"}
                    </small>
                  </div>
                  <div className="actions">
                    {(admin || e.email.toLowerCase() === data.staff.email.toLowerCase()) &&
                      data.outlookConfigured && (
                        <a
                          className="button"
                          href={`/api/outlook/connect?employeeId=${encodeURIComponent(e.id)}`}
                        >
                          {e.calendar.status === "connected" ? "Reconnect" : "Connect Outlook"}
                        </a>
                      )}
                    {(admin || e.email.toLowerCase() === data.staff.email.toLowerCase()) &&
                      e.calendar.status === "connected" && (
                        <button
                          disabled={busy}
                          onClick={() => {
                            if (confirm(`Disconnect ${e.name}'s Outlook calendar?`))
                              void run(() =>
                                request("/api/outlook/disconnect", { employeeId: e.id }),
                              );
                          }}
                        >
                          Disconnect
                        </button>
                      )}
                  </div>
                </article>
              ))}
            </section>
            {admin && (
              <section className="panel inset">
                <h2>Webhook endpoint</h2>
                <p>
                  Send booking events to your application.{" "}
                  {data.webhook?.configured
                    ? "A signing secret is configured."
                    : "No signing secret configured."}
                </p>
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const f = new FormData(e.currentTarget);
                    void command({
                      type: "saveWebhook",
                      url: formText(f, "url"),
                      secret: formText(f, "secret"),
                    });
                  }}
                >
                  <Field label="Endpoint URL">
                    <input
                      name="url"
                      type="url"
                      defaultValue={data.webhook?.url || ""}
                      placeholder="https://your-app.com/webhooks/dibs, blank to disable"
                    />
                  </Field>
                  <Field label="Signing secret, enter a new value to replace the configured secret">
                    <input
                      name="secret"
                      type="password"
                      minLength={16}
                      autoComplete="new-password"
                    />
                  </Field>
                  <small>
                    Use an operator-approved HTTPS host. Enter a signing secret of at least 16
                    characters for a new connection. Acme owns member emails.
                  </small>
                  <button className="primary" disabled={busy}>
                    Save webhook
                  </button>
                </form>
              </section>
            )}
            <section className="panel">
              <div className="panel-heading">
                <h2>Delivery activity</h2>
                <button onClick={refresh}>Refresh</button>
              </div>
              {data.deliveries.length ? (
                data.deliveries.map((d) => (
                  <article className="list-item" key={d.id}>
                    <div>
                      <h3>
                        {d.event} <span className="badge">{d.kind}</span>
                      </h3>
                      <p>
                        {d.status} · {d.attempts} attempts · Booking {d.bookingId}
                      </p>
                      {d.lastError && <p className="error-text">{d.lastError}</p>}
                      <small>Next attempt {date(d.nextAttemptAt)}</small>
                    </div>
                    {admin && d.status !== "delivered" && (
                      <button
                        disabled={busy}
                        onClick={() => command({ type: "retryDelivery", deliveryId: d.id })}
                      >
                        Retry delivery
                      </button>
                    )}
                  </article>
                ))
              ) : (
                <p className="inset muted">No delivery activity yet.</p>
              )}
            </section>
          </>
        )}
        {page === "Settings" && admin && (
          <div className="settings-grid">
            <section className="panel inset">
              <h2>Company details</h2>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const f = new FormData(e.currentTarget);
                  void command({
                    type: "saveCompany",
                    name: formText(f, "name"),
                    timeZone: formText(f, "timeZone"),
                  });
                }}
              >
                <Field label="Company name">
                  <input name="name" defaultValue={data.company.name} required />
                </Field>
                <Field label="IANA time zone">
                  <input name="timeZone" defaultValue={data.company.timeZone} required />
                </Field>
                <button className="primary" disabled={busy}>
                  Save company
                </button>
              </form>
            </section>
            <section className="panel inset">
              <h2>API credentials</h2>
              <p>
                Credentials grant API access. Store new tokens securely; they are shown only once.
              </p>
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  const name = formText(new FormData(e.currentTarget), "name");
                  setBusy(true);
                  setError("");
                  try {
                    const result = await request<{ token: string; snapshot: DashboardSnapshot }>(
                      "/api/staff/credentials",
                      { name },
                    );
                    setToken(result.token);
                    setData(result.snapshot);
                  } catch (err) {
                    setError((err as Error).message);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                <Field label="Credential name">
                  <input name="name" required placeholder="Production application" />
                </Field>
                <button disabled={busy}>Create credential</button>
              </form>
              {data.apiCredentials.map((c) => (
                <div className="credential" key={c.id}>
                  <div>
                    <strong>{c.name}</strong>
                    <small>
                      {c.prefix}… · {c.revokedAt ? "Revoked" : "Active"}
                    </small>
                  </div>
                  {!c.revokedAt && (
                    <button
                      disabled={busy}
                      onClick={() => {
                        if (confirm(`Revoke ${c.name}? Applications using it will lose access.`))
                          void command({ type: "revokeApiCredential", credentialId: c.id });
                      }}
                    >
                      Revoke
                    </button>
                  )}
                </div>
              ))}
            </section>
          </div>
        )}
        <footer className="app-footer">
          <span>Less admin. More human.</span>
          <span>dibs · Staff workspace</span>
        </footer>
      </main>
      {booking && (
        <Modal title="Booking details" close={() => setSelected(null)}>
          <div className="detail-head">
            <span className={`badge ${booking.status}`}>{booking.status}</span>
            <h2>{booking.memberName || booking.memberId}</h2>
            <p>{typeName(booking.bookingTypeId)}</p>
          </div>
          <dl>
            <dt>Member reference</dt>
            <dd>{booking.memberId}</dd>
            <dt>When</dt>
            <dd>
              {date(booking.start)} to {date(booking.end)}
            </dd>
            <dt>Team member</dt>
            <dd>{employeeName(booking.employeeId)}</dd>
            <dt>Calendar delivery</dt>
            <dd>
              {booking.syncStatus}
              {booking.outlookEventId && ` · ${booking.outlookEventId}`}
            </dd>
          </dl>
          <h3>Booking answers</h3>
          {Object.entries(booking.answers).length ? (
            Object.entries(booking.answers).map(([key, value]) => (
              <div className="answer" key={key}>
                <strong>
                  {data.bookingTypes
                    .find((t) => t.id === booking.bookingTypeId)
                    ?.fields.find((f) => f.key === key)?.label || key}
                </strong>
                <p>{value}</p>
                {data.bookingTypes
                  .find((t) => t.id === booking.bookingTypeId)
                  ?.fields.find((f) => f.key === key)?.type === "attachment" && (
                  <small>External attachment reference only. Dibs does not fetch this file.</small>
                )}
              </div>
            ))
          ) : (
            <p className="muted">No additional answers.</p>
          )}
          {booking.status === "confirmed" && (
            <>
              <hr />
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (confirm("Reschedule this booking?"))
                    void command({
                      type: "rescheduleBooking",
                      bookingId: booking.id,
                      start: new Date(moveStart).toISOString(),
                    });
                }}
              >
                <Field label="New date and time, your browser time zone">
                  <input
                    type="datetime-local"
                    required
                    value={moveStart}
                    onChange={(e) => setMoveStart(e.target.value)}
                  />
                </Field>
                <button disabled={busy}>Reschedule booking</button>
              </form>
              <Field label="Assign team member">
                <select
                  value={booking.employeeId}
                  disabled={busy}
                  onChange={(e) => {
                    if (confirm("Reassign this booking to the selected team member?"))
                      void command({
                        type: "reassignBooking",
                        bookingId: booking.id,
                        employeeId: e.target.value,
                      });
                  }}
                >
                  {data.employees
                    .filter((e) => e.active)
                    .map((e) => (
                      <option value={e.id} key={e.id}>
                        {e.name}
                      </option>
                    ))}
                </select>
              </Field>
              <button
                className="danger"
                disabled={busy}
                onClick={() => {
                  if (confirm("Cancel this booking? This cannot be undone."))
                    void command({ type: "cancelBooking", bookingId: booking.id });
                }}
              >
                Cancel booking
              </button>
            </>
          )}
          {error && (
            <p role="alert" className="alert">
              {error}
            </p>
          )}
        </Modal>
      )}
      {editor === "new" && (
        <Modal title="New booking" close={() => setEditor(null)}>
          <NewBooking data={data} busy={busy} save={(c) => command(c, true)} />
          {error && (
            <p role="alert" className="alert">
              {error}
            </p>
          )}
        </Modal>
      )}
      {editor && editor !== "new" && (
        <Modal
          title={"durationMinutes" in editor ? "Edit booking type" : "Edit team schedule"}
          close={() => setEditor(null)}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void command(
                "durationMinutes" in editor
                  ? { type: "saveBookingType", bookingType: editor }
                  : { type: "saveEmployee", employee: editor },
                true,
              );
            }}
          >
            {"durationMinutes" in editor ? (
              <TypeEditor value={editor} change={setEditor} employees={data.employees} />
            ) : (
              <ScheduleEditor value={editor} change={setEditor} admin={admin} />
            )}
            <div className="modal-actions">
              <button type="button" onClick={() => setEditor(null)}>
                Discard changes
              </button>
              <button className="primary" disabled={busy}>
                {busy ? "Saving…" : "Save changes"}
              </button>
            </div>
            {error && (
              <p role="alert" className="alert">
                {error}
              </p>
            )}
          </form>
        </Modal>
      )}
      {token && (
        <Modal
          title="Save your API token"
          close={() => {
            if (confirm("Have you saved this token? It cannot be shown again.")) setToken("");
          }}
        >
          <p>This token is shown only once. Copy it to a secure password manager.</p>
          <Field label="New API token">
            <textarea readOnly value={token} onFocus={(e) => e.target.select()} />
          </Field>
          <button
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(token);
                setNotice("Token copied.");
              } catch {
                setError("Copy failed. Select the token and copy it manually.");
              }
            }}
          >
            Copy token
          </button>
        </Modal>
      )}
    </div>
  );
}

function TypeEditor({
  value: t,
  change,
  employees,
}: {
  value: BookingType;
  change: (t: BookingType) => void;
  employees: Employee[];
}) {
  return (
    <>
      <Field label="Name">
        <input required value={t.name} onChange={(e) => change({ ...t, name: e.target.value })} />
      </Field>
      <Field label="Description">
        <textarea
          value={t.description}
          onChange={(e) => change({ ...t, description: e.target.value })}
        />
      </Field>
      <div className="form-grid">
        {(
          [
            ["durationMinutes", "Duration, minutes"],
            ["slotIntervalMinutes", "Slot interval, minutes"],
            ["bufferBeforeMinutes", "Buffer before, minutes"],
            ["bufferAfterMinutes", "Buffer after, minutes"],
            ["minimumNoticeHours", "Minimum notice, hours"],
            ["maximumAdvanceDays", "Advance booking, days"],
            ["cancellationNoticeHours", "Cancellation notice, hours"],
          ] as const
        ).map(([key, label]) => (
          <Field label={label} key={key}>
            <input
              type="number"
              min={key === "durationMinutes" || key === "slotIntervalMinutes" ? 1 : 0}
              required
              value={t[key]}
              onChange={(e) => change({ ...t, [key]: Number(e.target.value) })}
            />
          </Field>
        ))}
      </div>
      <label className="check">
        <input
          type="checkbox"
          checked={t.active}
          onChange={(e) => change({ ...t, active: e.target.checked })}
        />
        Active booking type
      </label>
      <h3>Eligible team members</h3>
      {employees.map((e) => (
        <label className="check" key={e.id}>
          <input
            type="checkbox"
            checked={t.employeeIds.includes(e.id)}
            onChange={(ev) =>
              change({
                ...t,
                employeeIds: ev.target.checked
                  ? [...t.employeeIds, e.id]
                  : t.employeeIds.filter((id) => id !== e.id),
              })
            }
          />
          {e.name}
        </label>
      ))}
      <h3>Calendar templates</h3>
      <p className="muted">
        Use {"{{memberName}}"} or a custom field key such as {"{{reason}}"}. Custom field keys
        insert the member's answer.
      </p>
      <Field label="Event subject template">
        <input
          required
          value={t.subjectTemplate}
          onChange={(e) => change({ ...t, subjectTemplate: e.target.value })}
        />
      </Field>
      <Field label="Event description template">
        <textarea
          value={t.descriptionTemplate}
          onChange={(e) => change({ ...t, descriptionTemplate: e.target.value })}
        />
      </Field>
      <h3>Custom booking fields</h3>
      {t.fields.map((f, i) => (
        <fieldset key={i}>
          <legend>Field {i + 1}</legend>
          <Field label="Key">
            <input
              required
              value={f.key}
              onChange={(e) =>
                change({
                  ...t,
                  fields: t.fields.map((v, j) => (j === i ? { ...v, key: e.target.value } : v)),
                })
              }
            />
          </Field>
          <Field label="Label">
            <input
              required
              value={f.label}
              onChange={(e) =>
                change({
                  ...t,
                  fields: t.fields.map((v, j) => (j === i ? { ...v, label: e.target.value } : v)),
                })
              }
            />
          </Field>
          <Field label="Type">
            <select
              value={f.type}
              onChange={(e) =>
                change({
                  ...t,
                  fields: t.fields.map((v, j) =>
                    j === i ? { ...v, type: e.target.value as typeof f.type } : v,
                  ),
                })
              }
            >
              {["text", "textarea", "select", "attachment"].map((v) => (
                <option key={v}>{v}</option>
              ))}
            </select>
          </Field>
          {f.type === "select" && (
            <Field label="Options, one per line">
              <textarea
                value={f.options?.join("\n") || ""}
                onChange={(e) =>
                  change({
                    ...t,
                    fields: t.fields.map((v, j) =>
                      j === i ? { ...v, options: e.target.value.split("\n") } : v,
                    ),
                  })
                }
              />
            </Field>
          )}
          <label className="check">
            <input
              type="checkbox"
              checked={f.required}
              onChange={(e) =>
                change({
                  ...t,
                  fields: t.fields.map((v, j) =>
                    j === i ? { ...v, required: e.target.checked } : v,
                  ),
                })
              }
            />
            Required
          </label>
          <button
            type="button"
            onClick={() => {
              if (confirm("Remove this custom field?"))
                change({ ...t, fields: t.fields.filter((_, j) => j !== i) });
            }}
          >
            Remove field
          </button>
        </fieldset>
      ))}
      <button
        type="button"
        onClick={() =>
          change({
            ...t,
            fields: [...t.fields, { key: "", label: "", type: "text", required: false }],
          })
        }
      >
        + Add custom field
      </button>
    </>
  );
}

function ScheduleEditor({
  value: e,
  change,
  admin,
}: {
  value: Employee;
  change: (e: Employee) => void;
  admin: boolean;
}) {
  return (
    <>
      {admin && (
        <>
          <Field label="Name">
            <input
              required
              value={e.name}
              onChange={(v) => change({ ...e, name: v.target.value })}
            />
          </Field>
          <Field label="Email">
            <input
              type="email"
              required
              value={e.email}
              onChange={(v) => change({ ...e, email: v.target.value })}
            />
          </Field>
          <label className="check">
            <input
              type="checkbox"
              checked={e.active}
              onChange={(v) => change({ ...e, active: v.target.checked })}
            />
            Active team member
          </label>
        </>
      )}
      <Field label="Schedule time zone, IANA name">
        <input
          required
          value={e.timeZone}
          onChange={(v) => change({ ...e, timeZone: v.target.value })}
        />
      </Field>
      <h3>Weekly working hours</h3>
      <p className="muted">Times use the team member's schedule time zone.</p>
      {e.workingHours.map((h, i) => (
        <div className="schedule-row" key={i}>
          <Field label="Day">
            <select
              value={h.day}
              onChange={(v) =>
                change({
                  ...e,
                  workingHours: e.workingHours.map((x, j) =>
                    j === i ? { ...x, day: Number(v.target.value) } : x,
                  ),
                })
              }
            >
              {["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"].map(
                (d, n) => (
                  <option value={n} key={d}>
                    {d}
                  </option>
                ),
              )}
            </select>
          </Field>
          {(["start", "end"] as const).map((k) => (
            <Field label={k} key={k}>
              <input
                type="time"
                required
                value={h[k]}
                onChange={(v) =>
                  change({
                    ...e,
                    workingHours: e.workingHours.map((x, j) =>
                      j === i ? { ...x, [k]: v.target.value } : x,
                    ),
                  })
                }
              />
            </Field>
          ))}
          <button
            type="button"
            aria-label={`Remove schedule window ${i + 1}`}
            onClick={() => change({ ...e, workingHours: e.workingHours.filter((_, j) => j !== i) })}
          >
            ✕
          </button>
        </div>
      ))}
      <button
        type="button"
        onClick={() =>
          change({
            ...e,
            workingHours: [...e.workingHours, { day: 1, start: "09:00", end: "17:00" }],
          })
        }
      >
        + Working hours
      </button>
      <h3>Unavailable periods</h3>
      <p className="muted">
        Exceptions block availability. Enter timestamps with an explicit time zone, such as
        2026-10-20T09:00:00+01:00.
      </p>
      {e.exceptions.map((x, i) => (
        <fieldset key={x.id}>
          <legend>Exception {i + 1}</legend>
          {(["start", "end", "reason"] as const).map((k) => (
            <Field label={k} key={k}>
              <input
                required
                value={x[k]}
                onChange={(v) =>
                  change({
                    ...e,
                    exceptions: e.exceptions.map((a, j) =>
                      j === i ? { ...a, [k]: v.target.value } : a,
                    ),
                  })
                }
              />
            </Field>
          ))}
          <button
            type="button"
            onClick={() => {
              if (confirm("Remove this unavailable period?"))
                change({ ...e, exceptions: e.exceptions.filter((_, j) => j !== i) });
            }}
          >
            Remove exception
          </button>
        </fieldset>
      ))}
      <button
        type="button"
        onClick={() =>
          change({
            ...e,
            exceptions: [
              ...e.exceptions,
              { id: crypto.randomUUID(), start: "", end: "", reason: "" },
            ],
          })
        }
      >
        + Unavailable period
      </button>
    </>
  );
}

function NewBooking({
  data,
  busy,
  save,
}: {
  data: DashboardSnapshot;
  busy: boolean;
  save: (c: CompanyCommand) => Promise<boolean>;
}) {
  const [typeId, setTypeId] = useState(data.bookingTypes.find((t) => t.active)?.id || "");
  const [day, setDay] = useState(new Date().toISOString().slice(0, 10));
  const [slots, setSlots] = useState<AvailableSlot[]>([]);
  const [start, setStart] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [key] = useState(() => crypto.randomUUID());
  const type = data.bookingTypes.find((t) => t.id === typeId);
  useEffect(() => {
    let active = true;
    setSlots([]);
    setStart("");
    if (!typeId || !day) return;
    setLoading(true);
    setError("");
    const from = new Date(`${day}T00:00:00`);
    const to = new Date(from);
    to.setDate(to.getDate() + 1);
    request<{ slots: AvailableSlot[] }>(
      `/api/staff/availability?${new URLSearchParams({ bookingTypeId: typeId, from: from.toISOString(), to: to.toISOString() })}`,
    )
      .then((r) => {
        if (active) setSlots(r.slots);
      })
      .catch((e) => {
        if (active) setError(e.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [typeId, day]);
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const answers: Record<string, string> = {};
    type?.fields.forEach((field) => {
      answers[field.key] = formText(f, `answer:${field.key}`);
    });
    void save({
      type: "createBooking",
      bookingTypeId: typeId,
      start,
      memberId: formText(f, "memberId"),
      memberName: formText(f, "memberName"),
      answers,
      idempotencyKey: key,
    });
  }
  return (
    <form onSubmit={submit}>
      <Field label="Booking type">
        <select required value={typeId} onChange={(e) => setTypeId(e.target.value)}>
          {data.bookingTypes
            .filter((t) => t.active)
            .map((t) => (
              <option key={t.id} value={t.id}>
                {t.name} · {t.durationMinutes} min
              </option>
            ))}
        </select>
      </Field>
      <Field label="Date, your browser time zone">
        <input type="date" required value={day} onChange={(e) => setDay(e.target.value)} />
      </Field>
      {loading ? (
        <p role="status">Checking availability…</p>
      ) : (
        <Field label="Available time">
          <select required value={start} onChange={(e) => setStart(e.target.value)}>
            <option value="">
              {slots.length ? "Choose a time" : "No available times on this date"}
            </option>
            {slots.map((s) => (
              <option key={s.start} value={s.start}>
                {date(s.start)} · {s.capacity} available
              </option>
            ))}
          </select>
        </Field>
      )}
      {error && (
        <p role="alert" className="alert">
          {error}
        </p>
      )}
      <Field label="Member reference">
        <input name="memberId" required />
      </Field>
      <Field label="Member name">
        <input name="memberName" />
      </Field>
      {type?.fields.map((f) => (
        <Field key={`${typeId}:${f.key}`} label={`${f.label}${f.required ? " *" : ""}`}>
          {f.type === "select" ? (
            <select name={`answer:${f.key}`} required={f.required}>
              <option value="">Choose…</option>
              {f.options?.map((o) => (
                <option key={o}>{o}</option>
              ))}
            </select>
          ) : f.type === "textarea" ? (
            <textarea name={`answer:${f.key}`} required={f.required} />
          ) : (
            <input
              name={`answer:${f.key}`}
              required={f.required}
              placeholder={
                f.type === "attachment"
                  ? "External file reference, not uploaded or fetched"
                  : undefined
              }
            />
          )}
        </Field>
      ))}
      <p className="muted">A team member is assigned from real availability when you book.</p>
      <button className="primary" disabled={busy || loading || !start}>
        {busy ? "Creating…" : "Create booking"}
      </button>
    </form>
  );
}
