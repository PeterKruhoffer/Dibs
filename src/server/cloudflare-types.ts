export interface Statement {
  bind(...values: unknown[]): Statement;
  first<T>(): Promise<T | null>;
  all<T>(): Promise<{ results: T[] }>;
  run(): Promise<unknown>;
}
export interface RuntimeEnv {
  COMPANIES: { getByName(name: string): { fetch(request: Request): Promise<Response> } };
  REGISTRY: { prepare(sql: string): Statement };
  DELIVERIES?: { send(body: { companyId: string }): Promise<void> };
  MICROSOFT_CLIENT_ID?: string;
  MICROSOFT_CLIENT_SECRET?: string;
  MICROSOFT_REDIRECT_URI?: string;
  APP_URL?: string;
  WORKOS_COOKIE_PASSWORD?: string;
  WORKOS_API_KEY?: string;
  WORKOS_CLIENT_ID?: string;
  WORKOS_REDIRECT_URI?: string;
  WEBHOOK_ALLOWED_HOSTS?: string;
}
export interface ObjectState {
  storage: {
    sql: { exec<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Iterable<T> };
    transactionSync<T>(callback: () => T): T;
    getAlarm(): Promise<number | null>;
    setAlarm(time: number): Promise<void>;
  };
}
