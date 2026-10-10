# Dibs

A Cloudflare Workers application with React and TanStack Start, Effect v4 for server logic, and Effect-native Alchemy v2 for infrastructure.

## Local development

Install [Bun 1.4.3](https://bun.sh), then run:

```sh
bun install --frozen-lockfile
bun run dev
```

No Cloudflare account or environment variables are needed for ordinary local development. The home page calls a TanStack server function that runs an Effect program. `GET /api/health` exposes the same status as JSON, with a UTC timestamp and caching disabled.

```sh
bun run check  # Formatting, lint, TypeScript, and tests
bun run build  # Production client and SSR build
bun run format
```

The committed route tree lets a fresh checkout typecheck without first starting Vite. Vite regenerates it when routes change.

## Cloudflare

Alchemy `2.0.0-beta.81` is pinned because v2 is still prerelease. Effect and its platform packages use stable `4.0.2`. Review Alchemy release notes before upgrading.

The package overrides keep Alchemy's transitive Effect adapters on `4.0.2` too. Their `4.0.3` releases require an Effect core version that is not currently published. Update or remove the overrides together with the Effect version pins.

`alchemy.run.ts` declares one Cloudflare Worker with client assets and TanStack SSR through `Cloudflare.Website.Vite`. Alchemy adds its Cloudflare build integration, so there is no Wrangler config or separate Cloudflare Vite plugin.

When you are ready to create Cloudflare resources, authenticate and choose a stage:

```sh
bunx alchemy profile edit --add cloudflare
bun run deploy --stage dev
# Use a separate stage for production:
bun run deploy --stage prod
```

Deploy provisions Cloudflare resources, including Alchemy's Cloudflare-backed state infrastructure. It performs its own Cloudflare-integrated build; a separate `bun run build` is not required first. Deployment is manual; CI only checks and builds the application.

For noninteractive deployment, configure `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` as secrets. `.env.example` documents these names. Never put tokens in Git or `VITE_*` variables, which Vite exposes to browser code.

Use `bun run dev:cloudflare --stage dev` when server code needs Worker bindings. Declare resources and bindings in `alchemy.run.ts` and derive binding types with the exported `WebsiteEnv` type. Plain Vite development does not supply `cloudflare:workers` or Cloudflare bindings. Alchemy development may require authentication and access to cloud resources, depending on the resources and remote settings.

## Amp orbs

`.agents/setup` installs pinned Bun and locked dependencies. `.amp/services.yaml` declares the supervised development server with `/api/health` as its readiness check.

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

References: [TanStack Start](https://tanstack.com/start/latest/docs/framework/react/overview), [Effect v4](https://effect.website/docs/v4/), [Alchemy TanStack integration](https://alchemy.run/cloudflare/frontend/tanstack-start/), [Amp orbs](https://ampcode.com/docs/orbs).
