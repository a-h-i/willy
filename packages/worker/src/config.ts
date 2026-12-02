import { type Capability, CapabilitySchema } from "@willy/shared";
import { type LaneLimits, parseLaneLimits } from "./lanes";

export interface TavilyConfig {
  token: string;
  rpm: number | null;
  rpd: number | null;
}

export type GeminiConfig = TavilyConfig;

export interface WorkerConfig {
  apiUrl: string;
  token: string;
  capabilities: Capability[];
  lanes: LaneLimits;
  logLevel: string;
  logPretty: boolean;
  tavily: TavilyConfig | null;
  gemini: GeminiConfig | null;
}

type Env = Record<string, string | undefined>;

/** A positive whole number from the variable, or null when it is unset or empty. */
function limitOf(env: Env, name: string): number | null {
  const raw = env[name]?.trim();
  if (!raw) return null;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
  return value;
}

function tavilyOf(env: Env): TavilyConfig | null {
  const token = env.WILLY_TAVILY_API_TOKEN?.trim();
  if (!token) return null;
  return {
    token,
    rpm: limitOf(env, "WILLY_TAVILY_RPM"),
    rpd: limitOf(env, "WILLY_TAVILY_RPD"),
  };
}

function geminiOf(env: Env): GeminiConfig | null {
  const token = env.WILLY_GEMINI_API_TOKEN?.trim();
  if (!token) return null;
  return {
    token,
    rpm: limitOf(env, "WILLY_GEMINI_RPM"),
    rpd: limitOf(env, "WILLY_GEMINI_RPD"),
  };
}

export function loadConfig(env: Env = process.env): WorkerConfig {
  const token = env.WILLY_WORKER_TOKEN;
  if (!token) throw new Error("WILLY_WORKER_TOKEN is required");
  const capabilities = (env.WILLY_CAPABILITIES ?? "")
    .split(",")
    .map((c) => c.trim())
    .filter((c) => c !== "")
    .map((c) => CapabilitySchema.parse(c));
  return {
    apiUrl: (env.WILLY_API_URL ?? "http://127.0.0.1:8787").replace(/\/+$/, ""),
    token,
    capabilities,
    lanes: parseLaneLimits(env),
    logLevel: env.WILLY_LOG_LEVEL || "info",
    logPretty: env.WILLY_LOG_FORMAT === "pretty",
    tavily: tavilyOf(env),
    gemini: geminiOf(env),
  };
}
