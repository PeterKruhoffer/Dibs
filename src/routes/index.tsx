import { createFileRoute, useRouter } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { Effect } from "effect";
import { useState } from "react";
import { readStatus } from "../server/status";

const getStatus = createServerFn({ method: "GET" }).handler(() =>
  Effect.runPromise(readStatus),
);

export const Route = createFileRoute("/")({
  loader: () => getStatus(),
  component: Home,
});

function Home() {
  const status = Route.useLoaderData();
  const router = useRouter();
  const [checking, setChecking] = useState(false);

  async function checkAgain() {
    setChecking(true);
    try {
      await router.invalidate({ sync: true });
    } finally {
      setChecking(false);
    }
  }

  return (
    <main className="page">
      <header className="header">
        <a className="wordmark" href="/" aria-label="Dibs home">
          dibs<span>.</span>
        </a>
        <span className="label">Project starter</span>
      </header>

      <section className="intro">
        <p className="eyebrow">A place to start</p>
        <h1>
          First dibs on
          <br />
          what comes next.
        </h1>
        <p className="description">
          The project is running. Start with a route, put server logic in
          Effect, and deploy to Cloudflare when you&apos;re ready.
        </p>
      </section>

      <section className="status" aria-label="Server status">
        <div>
          <p className="status-title">
            <span className="dot" />
            Server responding
          </p>
          <p className="status-detail" aria-live="polite">
            Effect returned <code>{status.status}</code> at{" "}
            <time dateTime={status.checkedAt}>
              {status.checkedAt.slice(11, 19)} UTC
            </time>
            .
          </p>
        </div>
        <button type="button" onClick={checkAgain} disabled={checking}>
          {checking ? "Checking…" : "Check again"}
        </button>
      </section>

      <section className="stack" aria-label="Project stack">
        <article>
          <p className="label">Application</p>
          <h2>TanStack Start</h2>
          <p>React, file-based routes, and server functions.</p>
        </article>
        <article>
          <p className="label">Server logic</p>
          <h2>Effect v4</h2>
          <p>Typed effects, services, and error handling.</p>
        </article>
        <article>
          <p className="label">Infrastructure</p>
          <h2>Alchemy v2</h2>
          <p>Cloudflare Workers declared in TypeScript.</p>
        </article>
      </section>

      <footer>
        <span>
          Edit <code>src/routes/index.tsx</code> to make it yours.
        </span>
        <a href="/api/health">
          View health endpoint <span aria-hidden="true">↗</span>
        </a>
      </footer>
    </main>
  );
}
