export interface Config {
  databaseUrl: string;
  host: string;
  port: number;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  return {
    databaseUrl: env.DATABASE_URL ?? "postgres://willy:willy@localhost:55433/willy",
    host: env.WILLY_HOST ?? "127.0.0.1",
    port: Number(env.WILLY_PORT ?? 8787),
  };
}
