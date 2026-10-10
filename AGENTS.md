# Dibs

- Use Bun 1.4.3 and the committed `bun.lock`. Run `bun install --frozen-lockfile`.
- This project uses Effect v4, Alchemy v2, React, and TanStack Start. Do not use Effect v3 or Alchemy v1 APIs.
- `src/routes` owns file-based routes. Vite generates `src/routeTree.gen.ts`; do not edit it by hand. Keep it tracked so a fresh checkout can typecheck before starting Vite.
- Put server-only Effect programs in `src/server`. Run effects at the TanStack server-function or HTTP-handler boundary. Keep infrastructure imports out of application runtime code.
- `alchemy.run.ts` is the source of truth for Cloudflare infrastructure. Alchemy injects the Cloudflare Vite integration. Do not add Wrangler configuration or `@cloudflare/vite-plugin`.
- `bun run dev` is credential-free. `bun run dev:cloudflare` uses Alchemy's Cloudflare runtime for binding-dependent development.
- Run `bun run check` and `bun run build` after changes. Use `bun run format` for Biome fixes. Do not format generated route code.
- `.agents/setup` installs dependencies. `.amp/services.yaml` declares the development server. Run `amp orb services ensure` to start the preview.
- Never deploy or change shared Cloudflare resources without the user's approval. Never commit secrets or place them in `VITE_*` variables.
