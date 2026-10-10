# Dibs

A Cloudflare Workers application with React and TanStack Start, Effect v4 for server logic, and Effect-native Alchemy v2 for infrastructure.

## Local development

Use Node.js 24 LTS and [pnpm 12.11.1](https://pnpm.io/installation), then run:

```sh
pnpm install --frozen-lockfile
pnpm dev
```

No Cloudflare account or environment variables are needed for ordinary local development. The home page calls a TanStack server function that runs an Effect program. `GET /api/health` exposes the same status as JSON, with a UTC timestamp and caching disabled.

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

`alchemy.run.ts` declares one Cloudflare Worker with client assets and TanStack SSR through `Cloudflare.Website.Vite`. Alchemy adds its Cloudflare build integration, so there is no Wrangler config or separate Cloudflare Vite plugin.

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

Use the portal URL printed by Amp to open the application. There is no resume hook because this starter needs no authentication repair or database reconnect. The setup becomes available to future project orbs once these files reach the repository's default branch.

## Files

- `src/routes/`: pages and HTTP routes.
- `src/server/`: server-side Effect programs.
- `src/router.tsx`: TanStack router.
- `alchemy.run.ts`: Cloudflare infrastructure.
- `.github/workflows/ci.yml`: dependency installation, checks, and production build.

References: [Vite+](https://viteplus.dev/guide/), [pnpm supply-chain security](https://pnpm.io/supply-chain-security), [TanStack Start](https://tanstack.com/start/latest/docs/framework/react/overview), [Effect v4](https://effect.website/docs/v4/), [Alchemy TanStack integration](https://alchemy.run/cloudflare/frontend/tanstack-start/), [Amp orbs](https://ampcode.com/docs/orbs).
