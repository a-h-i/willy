import { type Capability, CapabilitySchema } from "@willy/shared";
import { type LaneLimits, parseLaneLimits } from "./lanes";

export interface WorkerConfig {
  apiUrl: string;
  token: string;
  capabilities: Capability[];
  concurrency: number;
  lanes: LaneLimits;
  logLevel: string;
  logPretty: boolean;
}

type Env = Record<string, string | undefined>;

export function loadConfig(env: Env = process.env): WorkerConfig {
  const token = env.WILLY_WORKER_TOKEN;
  if (!token) throw new Error("WILLY_WORKER_TOKEN is required");
  const capabilities = (env.WILLY_CAPABILITIES ?? "")
    .split(",")
    .map((c) => c.trim())
    .filter((c) => c !== "")
    .map((c) => CapabilitySchema.parse(c));
  const concurrency = Number(env.WILLY_CONCURRENCY ?? 2);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 10) {
    throw new Error("WILLY_CONCURRENCY must be an integer from 1 to 10");
  }
  return {
    apiUrl: (env.WILLY_API_URL ?? "http://127.0.0.1:8787").replace(/\/+$/, ""),
    token,
    capabilities,
    concurrency,
    lanes: parseLaneLimits(env),
    logLevel: env.WILLY_LOG_LEVEL || "info",
    logPretty: env.WILLY_LOG_FORMAT === "pretty",
  };
}
