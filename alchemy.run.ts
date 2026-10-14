import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import * as Effect from "effect/Effect";
import * as Config from "effect/Config";
import * as Redacted from "effect/Redacted";

export const Registry = Cloudflare.D1.Database("Registry", { migrations: "./migrations" });
export const Deliveries = Cloudflare.Queues.Queue("Deliveries");
export const Website = Cloudflare.Website.Vite("Website", {
  main: "./src/worker.ts",
  compatibility: { date: "2026-10-10", flags: ["nodejs_compat"] },
  env: {
    COMPANIES: Cloudflare.DurableObject("CompanyObject", { className: "CompanyObject" }),
    REGISTRY: Registry,
    DELIVERIES: Deliveries,
    MICROSOFT_CLIENT_ID: Config.String("MICROSOFT_CLIENT_ID").pipe(Config.withDefault("")),
    MICROSOFT_CLIENT_SECRET: Config.Redacted("MICROSOFT_CLIENT_SECRET").pipe(
      Config.withDefault(Redacted.make("")),
    ),
    MICROSOFT_REDIRECT_URI: Config.String("MICROSOFT_REDIRECT_URI").pipe(Config.withDefault("")),
    APP_URL: Config.String("APP_URL").pipe(Config.withDefault("")),
    WORKOS_COOKIE_PASSWORD: Config.Redacted("WORKOS_COOKIE_PASSWORD").pipe(
      Config.withDefault(Redacted.make("")),
    ),
    WORKOS_API_KEY: Config.Redacted("WORKOS_API_KEY").pipe(Config.withDefault(Redacted.make(""))),
    WORKOS_CLIENT_ID: Config.String("WORKOS_CLIENT_ID").pipe(Config.withDefault("")),
    WORKOS_REDIRECT_URI: Config.String("WORKOS_REDIRECT_URI").pipe(Config.withDefault("")),
    WEBHOOK_ALLOWED_HOSTS: Config.String("WEBHOOK_ALLOWED_HOSTS").pipe(Config.withDefault("")),
  },
  crons: ["*/5 * * * *"],
});
export type WebsiteEnv = Cloudflare.InferEnv<typeof Website>;

export default Alchemy.Stack(
  "Dibs",
  {
    providers: Cloudflare.providers(),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    const website = yield* Website;
    const deliveries = yield* Deliveries;
    yield* Cloudflare.Queues.Consumer("DeliveryConsumer", {
      queueId: deliveries.queueId,
      scriptName: website.workerName,
      settings: { batchSize: 1, maxRetries: 3 },
    });
    return { url: website.url.as<string>() };
  }),
);
