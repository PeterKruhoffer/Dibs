import { AsyncLocalStorage } from "node:async_hooks";
import type { CompanyState, CompanyCommand, CommandContext } from "../shared/contracts";
import { applyCommand, createCompany, createDemoCompany, BookingError } from "./booking";
import type { RuntimeEnv } from "./cloudflare-types";

const bindings = new AsyncLocalStorage<RuntimeEnv>();
const local = new AsyncLocalStorage<{
  id: string;
  read(): CompanyState;
  command(command: CompanyCommand, context: CommandContext): CompanyState;
}>();
export const withCompany = <T>(
  company: NonNullable<ReturnType<typeof local.getStore>>,
  action: () => T,
): T => local.run(company, action);
export const withRuntime = <T>(env: RuntimeEnv, action: () => T): T => bindings.run(env, action);
export function runtimeEnv(): RuntimeEnv {
  const env = bindings.getStore();
  if (!env?.COMPANIES || !env.REGISTRY) throw new Error("Cloudflare storage bindings are required");
  return env;
}
const demoEnabled = () => import.meta.env.DEV && process.env.DIBS_DEMO_MODE === "true";
let demo: CompanyState | undefined;
function demoState(now: number): CompanyState {
  return { ...createDemoCompany(now), id: "demo-acme" };
}
let serial: Promise<unknown> = Promise.resolve();
function locally<T>(action: () => T): Promise<T> {
  const result = serial.then(action);
  serial = result.catch(() => undefined);
  return result;
}
async function call(
  id: string,
  body?: { command: CompanyCommand; context: CommandContext },
): Promise<CompanyState> {
  const company = local.getStore();
  if (company?.id === id)
    return body ? company.command(body.command, body.context) : company.read();
  const response = await runtimeEnv()
    .COMPANIES.getByName(id)
    .fetch(
      new Request("https://company.internal/state", {
        method: body ? "POST" : "GET",
        headers: { "x-company-id": id, "content-type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );
  if (!response.ok) throw new BookingError(response.status, await response.text());
  return response.json();
}
export async function readCompany(id: string): Promise<CompanyState> {
  if (id === "demo-acme" && demoEnabled())
    return locally(() => structuredClone((demo ??= demoState(Date.now()))));
  return call(id);
}
export async function executeCommand(
  id: string,
  command: CompanyCommand,
  context: CommandContext,
): Promise<CompanyState> {
  if (id === "demo-acme" && demoEnabled())
    return locally(() => {
      demo = applyCommand(demo ?? demoState(context.now), command, context);
      return structuredClone(demo);
    });
  return call(id, { command, context });
}
export async function resetDemo(): Promise<void> {
  if (!demoEnabled()) throw new Error("Nonpersistent demo mode is disabled");
  await locally(() => {
    demo = demoState(Date.now());
  });
}
export async function digest(value: string): Promise<string> {
  return Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))),
    (v) => v.toString(16).padStart(2, "0"),
  ).join("");
}
export async function authenticateApiKey(token: string): Promise<string | null> {
  const hash = await digest(token);
  if (demoEnabled()) {
    const state = await readCompany("demo-acme");
    return state.apiCredentials.some((key) => key.hash === hash && !key.revokedAt)
      ? state.id
      : null;
  }
  const row = await runtimeEnv()
    .REGISTRY.prepare("SELECT company_id FROM api_keys WHERE digest = ?")
    .bind(hash)
    .first<{ company_id: string }>();
  if (!row) return null;
  const state = await readCompany(row.company_id);
  return state.apiCredentials.some((key) => key.hash === hash && !key.revokedAt) ? state.id : null;
}
export { createCompany };
