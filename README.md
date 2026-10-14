# Dibs

A booking API and staff workspace on Cloudflare. Companies own their member authentication, customer-facing UI, files, and member emails. Dibs owns scheduling, employee allocation, booking records, calendar synchronization, and signed change notifications.

The application uses React and TanStack Start, Effect v4 at server boundaries, and Effect-native Alchemy v2 for infrastructure. No additional dependencies were needed for the booking application.

## Local development

Use Node.js 24 LTS and [pnpm 12.11.1](https://pnpm.io/installation), then run:

```sh
pnpm install --frozen-lockfile
DIBS_DEMO_MODE=true pnpm dev
```

This starts an isolated, nonpersistent Acme staff demo without Cloudflare, WorkOS, or Microsoft credentials. It contains example bookings, a schedule conflict, two booking types, and three employees. Changes can disappear on server reload; the banner identifies this mode. The demo never sends calendar events or webhooks. API credentials created in the demo work against its local API until reset/reload. Plain `pnpm dev` shows the sign-in page unless real authentication is configured. Demo authentication is compiled out of production, even if the environment variable is present.

`GET /api/health` returns service health with a UTC timestamp and caching disabled. Health does not claim that WorkOS, Outlook, or Cloudflare bindings are configured.

```sh
pnpm check  # Oxfmt, type-aware Oxlint, TypeScript checks, and Vitest
pnpm build  # Production client and SSR build
pnpm format
```

Vite+ `1.1.0` provides the dev server, production build, Oxc linting and formatting, and Vitest. All tool configuration lives in `vite.config.ts`. The `vite` alias and pnpm override make TanStack Start and Alchemy resolve Vite+'s bundled Vite too. The narrow peer-version rule accounts for the alias reporting `1.1.0` while containing Vite `8.3.3`.

The committed route tree lets a fresh checkout typecheck without first starting Vite. Vite regenerates it when routes change.

## Dependency security

`pnpm-workspace.yaml` applies these rules to local and CI installs:

- Wait 24 hours after publication before resolving any dependency, including transitives. Fail if publication dates are missing or no old-enough version satisfies the requested range.
- Reject provenance downgrades for releases from the last 30 days. Older releases skip this trust check because legacy backports, such as SemVer 6, did not consistently publish provenance. Age and integrity checks still apply. This is a compatibility tradeoff, not proof that older packages are safe.
- Reject exotic transitive sources such as Git URLs and direct tarball URLs.
- Fail on unreviewed dependency install scripts. Currently no dependency scripts are approved. The exact Workerd version's downloader is disabled; its binary comes from the locked optional platform package.
- Recheck supply-chain policy on frozen-lockfile installs. Do not treat the lockfile as implicitly trusted.
- Do not install agent skills shipped by dependencies.

Dependencies and pnpm are pinned, and CI uses `--frozen-lockfile`. Review new install scripts before adding exact-version `allowBuilds` decisions. Keep release-age exclusions empty. Use an older compatible release or wait when the age gate blocks an update. These controls reduce risk; they do not detect every compromised package or sandbox code executed by builds and tests.

## Cloudflare

Alchemy `2.0.0-beta.81` is pinned because v2 is still prerelease. Effect and its platform packages use stable `4.0.2`. Review Alchemy release notes before upgrading.

The package overrides keep Alchemy's transitive Effect adapters on `4.0.2` too. Their `4.0.3` releases require an Effect core version that is not currently published. Update or remove the overrides together with the Effect version pins.

`alchemy.run.ts` declares a Worker with client assets and TanStack SSR, a SQLite-backed company Durable Object namespace, a D1 company/API-key directory, a delivery Queue, and a five-minute recovery cron. Alchemy adds its Cloudflare build integration, so there is no Wrangler config or separate Cloudflare Vite plugin. D1 registry migrations live in `migrations/` and apply through Alchemy deployment.

Each company's Durable Object checks availability, assigns an employee, saves the booking, and records pending external delivery in one synchronous transaction. Queues transport work; persistent alarms recover it if queue delivery fails. D1 is an index, not a second booking authority. Credential revocation is checked against authoritative company state. OAuth tokens and webhook secrets are encrypted before SQLite storage, using the cookie password with company/purpose binding. Preserve that key; changing it requires re-encrypting integration records before rollout, not simply replacing the environment value.

When you are ready to create Cloudflare resources, authenticate and choose a stage:

```sh
pnpm exec alchemy profile edit --add cloudflare
pnpm run deploy --stage dev
# Use a separate stage for production:
pnpm run deploy --stage prod
```

Deploy provisions Cloudflare resources, including Alchemy's Cloudflare-backed state infrastructure. It performs its own Cloudflare-integrated build; a separate `pnpm build` is not required first. Deployment is manual; CI only checks and builds the application.

For noninteractive deployment, configure `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` as secrets. `.env.example` documents these names. Never put tokens in Git or `VITE_*` variables, which Vite exposes to browser code.

Use `pnpm dev:cloudflare --stage dev` when server code needs Worker bindings. Alchemy runs on Node.js; Bun is not required. Declare resources and bindings in `alchemy.run.ts` and derive binding types with the exported `WebsiteEnv` type. Plain Vite development does not supply `cloudflare:workers` or Cloudflare bindings. Alchemy development may require authentication and access to cloud resources, depending on the resources and remote settings.

## Amp orbs

`.agents/setup` uses the pinned pnpm version and installs locked dependencies. It bootstraps pnpm if needed using the orb's Node.js and npm. `.amp/services.yaml` declares the supervised development server with `/api/health` as its readiness check.

```sh
amp orb services ensure
```

Use the portal URL printed by Amp to open the application. The declared service explicitly enables the local demo and does not require authentication repair or a database reconnect.

## Staff authentication

Create or select a WorkOS AuthKit application intended for Dibs. Do not repurpose an unrelated application. Register the exact `https://YOUR_DIBS_HOST/auth/callback` redirect. Set the server-only variables in `.env.example`, with a random `WORKOS_COOKIE_PASSWORD` of at least 32 characters. `APP_URL` and callback must share an origin. Provision organization memberships in WorkOS; the `admin` role manages staff identity, booking types, credentials, and integrations. Other active members can manage company bookings, schedules, and their own calendar connection.

AuthKit uses authorization code, PKCE, and authenticated encrypted HttpOnly cookies. App sessions expire after eight hours. Every request revalidates active WorkOS membership and current roles. Logout clears the Dibs cookie, not the upstream WorkOS session. Multiple memberships require an organization selected by the hosted authentication flow; ambiguous organization selection fails closed. Self-service company signup and invitation administration are not implemented.

## Acme server-to-server API

Create a credential in the staff workspace's Settings. It is shown once and only its SHA-256 digest is stored. Keep it on Acme's backend, never in browser code. Dibs trusts that backend to authenticate members and provide `X-Dibs-Member-Id`; the API key cannot establish that a supplied ID really belongs to the end user.

| Method | Path                                               | Purpose                                                                |
| ------ | -------------------------------------------------- | ---------------------------------------------------------------------- |
| GET    | `/api/v1/booking-types`                            | Active types, scheduling settings, and configured fields               |
| GET    | `/api/v1/availability?bookingTypeId=…&from=…&to=…` | ISO timestamp range, at most 31 days, with remaining employee capacity |
| POST   | `/api/v1/bookings`                                 | Automatically allocate one available employee                          |
| GET    | `/api/v1/bookings`                                 | List the supplied member's bookings                                    |
| GET    | `/api/v1/bookings/:id`                             | Read the supplied member's booking                                     |
| POST   | `/api/v1/bookings/:id/cancel`                      | Cancel subject to the member cutoff                                    |
| POST   | `/api/v1/bookings/:id/reschedule`                  | Move to an available time subject to the member cutoff                 |

Every request requires `Authorization: Bearer YOUR_SERVER_API_KEY`. Booking read/write requests additionally require `X-Dibs-Member-Id`. Creation requires `Idempotency-Key` and JSON:

```json
{
  "bookingTypeId": "consultation",
  "start": "2026-11-02T09:00:00Z",
  "memberName": "Optional display name",
  "answers": {
    "goals": "Feedback on experience section",
    "resume": "acme-document:123"
  }
}
```

Answers must match the booking type's fields. Attachment answers are opaque Acme references, never uploaded or fetched by Dibs. Repeated creation with the same key and payload returns the same booking. Changing that payload returns `409`. Capacity is rechecked when committing; an availability response is not a reservation. Rescheduling takes `{"start":"ISO timestamp"}` and cancellation takes `{}`. Member-owned endpoints return `404` for other members' bookings. Employees are not selectable or exposed by the member-facing responses. Errors are JSON with `error` and `code`; authentication, validation, and conflicts use `401`, `400`, and `409` respectively.

## Webhooks and Outlook

Acme owns email delivery. Configure its webhook endpoint and a signing secret of at least 16 characters in Integrations. The operator must set `WEBHOOK_ALLOWED_HOSTS` to exact approved destination hostnames. Approve only hosts with trusted/operator-controlled DNS, never arbitrary tenant-controlled domains. This restriction avoids relying on a vulnerable DNS-check-then-fetch sequence. HTTPS is required, private literal IPs and redirects are rejected, and nonstandard ports are rejected. An empty URL disables future webhook delivery.

Webhook bodies include `version`, stable `id`, `type`, `companyId`, `createdAt`, and a versioned `booking` snapshot. Events are `booking.created`, `booking.rescheduled`, `booking.cancelled`, and `booking.reassigned`. Verify `X-Dibs-Signature`, which is `v1=` followed by the hex HMAC-SHA256 of `X-Dibs-Timestamp + "." + rawBody`, using the configured secret. Reject stale timestamps and deduplicate `X-Dibs-Event-Id`. Delivery is at least once. Failures retry with exponential delay capped at one hour; pending work remains durable beyond Queue retry exhaustion. Staff can inspect failures and retry. Demo mode records pending work but never delivers it.

For Outlook, register a Microsoft application and the exact `/api/outlook/callback` redirect. Set the Microsoft variables and public HTTPS `APP_URL`. Each employee connects their own mailbox with delegated `User.Read`, `Calendars.ReadWrite`, and `offline_access`. The Microsoft mailbox must match the employee's configured email. A mailbox cannot back multiple employees in the same company. Dibs creates private appointments with no member attendees, so Outlook does not send member invitations. Meeting-link generation is deferred.

Normal Outlook busy periods block new bookings. Disconnected calendars, failed imports, and connected calendars older than 15 minutes cannot receive new assignments. Dibs confirmations survive calendar outages; calendar status remains pending/error and delivery retries. New employee records need a connected calendar before accepting real bookings. Existing booking conflicts stay visible until staff repair the schedule, reassign, reschedule, or cancel and then resolve the flag. Dibs does not automatically cancel or reassign them.

Graph notifications invalidate imported availability and trigger reconciliation. Subscriptions renew, expired subscriptions are recreated, and bounded calendar-view polling recovers missed changes. Valid incoming time moves and cancellations update Dibs and notify Acme without echoing calendar writes. Invalid moves flag conflicts without overwriting Outlook. External edits are asynchronous and can race with booking creation; there is no atomic transaction across Dibs and Outlook.

## Verification and remaining limits

Vitest covers booking allocation and overlap boundaries, cancellation/rescheduling rules, DST, configured fields, idempotency, tenant/member access, CSRF, WorkOS membership changes, signed delivery, uncertain calendar creates, in-flight changes, durable recovery, and encrypted secrets. Repository tests use disposable Node SQLite. A separate local workerd smoke exercised actual SQLite-backed Durable Object fetch, persistence across restart, and alarm execution.

Real hosted WorkOS login and Microsoft 365 synchronization still require credentials and accounts and have not been verified live. The credential-free Vite build is not an Alchemy deployment or a full Cloudflare-integrated build. Do not call the application production-ready on those checks alone.

This first release targets small companies. Company state is currently serialized into a single SQLite row and loaded as a whole. High-volume use needs normalized booking/delivery tables, pagination, retention controls, and load testing before hitting storage or CPU limits. Scheduling supports at most 100 employees, 100 booking types, and 10 custom fields per type. Overnight hours use separate daily ranges. Group sessions, multiple employees per appointment, rooms/resources, payments, member login, file storage, and outbound member email are intentionally absent.

## Files

- `src/routes/`: pages and HTTP routes.
- `src/server/`: server-side Effect programs.
- `src/router.tsx`: TanStack router.
- `alchemy.run.ts`: Cloudflare infrastructure.
- `.github/workflows/ci.yml`: dependency installation, checks, and production build.

References: [Vite+](https://viteplus.dev/guide/), [pnpm supply-chain security](https://pnpm.io/supply-chain-security), [TanStack Start](https://tanstack.com/start/latest/docs/framework/react/overview), [Effect v4](https://effect.website/docs/v4/), [Alchemy TanStack integration](https://alchemy.run/cloudflare/frontend/tanstack-start/), [Amp orbs](https://ampcode.com/docs/orbs).
