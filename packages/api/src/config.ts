export interface Config {
  databaseUrl: string;
  host: string;
  port: number;
  logLevel: string;
  logPretty: boolean;
  metrics: boolean;
}

type Env = Record<string, string | undefined>;

export function loadConfig(env: Env = process.env): Config {
  return {
    databaseUrl: env.DATABASE_URL ?? "postgres://willy:willy@localhost:55433/willy",
    host: env.WILLY_HOST ?? "127.0.0.1",
    port: Number(env.WILLY_PORT ?? 8787),
    logLevel: env.WILLY_LOG_LEVEL || "info",
    logPretty: env.WILLY_LOG_FORMAT === "pretty",
    metrics: env.WILLY_METRICS === "1",
  };
}

/** Hosts (`host` for any port, or `host:port`) the dashboard routes answer to. */
export function allowedHosts(env: Env = process.env): string[] {
  const bind = env.WILLY_HOST;
  const wildcard = !bind || bind === "0.0.0.0" || bind === "::";
  const extra = (env.WILLY_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim())
    .filter((h) => h !== "");
  return [
    "127.0.0.1",
    "localhost",
    "[::1]",
    ...(wildcard ? [] : [bind.includes(":") && !bind.startsWith("[") ? `[${bind}]` : bind]),
    ...extra,
  ];
}
