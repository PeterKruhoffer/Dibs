import { createRootRoute, HeadContent, Link, Outlet, Scripts } from "@tanstack/react-router";
import stylesheet from "../styles.css?url";

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: "Dibs" },
      {
        name: "description",
        content:
          "Dibs staff workspace. Manage bookings, team availability, and calendar connections.",
      },
    ],
    links: [{ rel: "stylesheet", href: stylesheet }],
  }),
  component: RootDocument,
  notFoundComponent: () => (
    <main className="page">
      <h1>Page not found.</h1>
      <Link to="/">Back to Dibs</Link>
    </main>
  ),
  errorComponent: () => (
    <main className="page">
      <h1>Something went wrong.</h1>
      <p>Reload the page to try again.</p>
    </main>
  ),
});

function RootDocument() {
  return (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        <Outlet />
        <Scripts />
      </body>
    </html>
  );
}
