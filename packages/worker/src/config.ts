import { homedir } from "node:os";
import { type Capability, CapabilitySchema, EMBED_MODEL, embedCapability } from "@willy/shared";
import { type LaneLimits, parseLaneLimits } from "./lanes";

export interface TavilyConfig {
  token: string;
  rpm: number | null;
  rpd: number | null;
}

export interface RateLimits {
  rpm: number | null;
  rpd: number | null;
}

/** One DeepSeek key: its web search limits and its models' limits. */
export interface DeepSeekConfig {
  token: string;
  search: RateLimits;
  models: RateLimits;
}

export type GeminiConfig = TavilyConfig;

export type AnthropicConfig = TavilyConfig;

export interface OpenAiConfig {
  baseUrl: string;
  apiKey: string;
  rpm: number | null;
  rpd: number | null;
}

export interface WorkerConfig {
  apiUrl: string;
  token: string;
  capabilities: Capability[];
  lanes: LaneLimits;
  logLevel: string;
  logPretty: boolean;
  deepseek: DeepSeekConfig | null;
  tavily: TavilyConfig | null;
  gemini: GeminiConfig | null;
  anthropic: AnthropicConfig | null;
  openai: OpenAiConfig | null;
  embed: boolean;
  cacheDir: string;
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

function deepseekOf(env: Env): DeepSeekConfig | null {
  const token = env.WILLY_DEEPSEEK_API_TOKEN?.trim();
  if (!token) return null;
  return {
    token,
    search: {
      rpm: limitOf(env, "WILLY_DEEPSEEK_SEARCH_RPM"),
      rpd: limitOf(env, "WILLY_DEEPSEEK_SEARCH_RPD"),
    },
    models: { rpm: limitOf(env, "WILLY_DEEPSEEK_RPM"), rpd: limitOf(env, "WILLY_DEEPSEEK_RPD") },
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

function anthropicOf(env: Env): AnthropicConfig | null {
  const token = env.WILLY_ANTHROPIC_API_TOKEN?.trim();
  if (!token) return null;
  return {
    token,
    rpm: limitOf(env, "WILLY_ANTHROPIC_RPM"),
    rpd: limitOf(env, "WILLY_ANTHROPIC_RPD"),
  };
}

function openaiOf(env: Env): OpenAiConfig | null {
  const baseUrl = env.WILLY_OPENAI_BASE_URL?.trim();
  const apiKey = env.WILLY_OPENAI_API_TOKEN?.trim();
  if (!baseUrl && !apiKey) return null;
  if (!baseUrl) throw new Error("WILLY_OPENAI_BASE_URL is required with WILLY_OPENAI_API_TOKEN");
  if (!apiKey) throw new Error("WILLY_OPENAI_API_TOKEN is required with WILLY_OPENAI_BASE_URL");
  const protocol = URL.canParse(baseUrl) ? new URL(baseUrl).protocol : "";
  if (protocol !== "http:" && protocol !== "https:") {
    throw new Error("WILLY_OPENAI_BASE_URL must be an http or https URL");
  }
  return {
    baseUrl: baseUrl.replace(/\/+$/, ""),
    apiKey,
    rpm: limitOf(env, "WILLY_OPENAI_RPM"),
    rpd: limitOf(env, "WILLY_OPENAI_RPD"),
  };
}

/** `WILLY_WORKER_EMBED`: unset, empty or `0` is off, `1` is on, anything else is refused. */
function embedOf(env: Env): boolean {
  const raw = env.WILLY_WORKER_EMBED?.trim() ?? "";
  if (raw === "" || raw === "0") return false;
  if (raw === "1") return true;
  throw new Error("WILLY_WORKER_EMBED must be 0 or 1");
}

function cacheDirOf(env: Env): string {
  const base = env.XDG_CACHE_HOME?.trim() || `${env.HOME?.trim() || homedir()}/.cache`;
  return `${base}/willy`;
}

export function loadConfig(env: Env = process.env): WorkerConfig {
  const token = env.WILLY_WORKER_TOKEN;
  if (!token) throw new Error("WILLY_WORKER_TOKEN is required");
  const capabilities = (env.WILLY_CAPABILITIES ?? "")
    .split(",")
    .map((c) => c.trim())
    .filter((c) => c !== "")
    .map((c) => CapabilitySchema.parse(c));
  const embed = embedOf(env);
  if (embed) capabilities.push(embedCapability(EMBED_MODEL));
  return {
    apiUrl: (env.WILLY_API_URL ?? "http://127.0.0.1:8787").replace(/\/+$/, ""),
    token,
    capabilities,
    lanes: parseLaneLimits(env),
    logLevel: env.WILLY_LOG_LEVEL || "info",
    logPretty: env.WILLY_LOG_FORMAT === "pretty",
    deepseek: deepseekOf(env),
    tavily: tavilyOf(env),
    gemini: geminiOf(env),
    anthropic: anthropicOf(env),
    openai: openaiOf(env),
    embed,
    cacheDir: env.WILLY_WORKER_CACHE_DIR?.trim() || cacheDirOf(env),
  };
}

/** What the worker warns about at start: an OpenAI-compatible base URL on DeepSeek's own host while no DeepSeek key is set, and `ANTHROPIC_CUSTOM_HEADERS` beside an Anthropic key. */
export function configWarnings(config: WorkerConfig, env: Env = process.env): string[] {
  const warnings: string[] = [];
  if (
    config.deepseek === null &&
    config.openai !== null &&
    new URL(config.openai.baseUrl).hostname === "api.deepseek.com"
  ) {
    warnings.push(
      "WILLY_OPENAI_BASE_URL is DeepSeek's API: set WILLY_DEEPSEEK_API_TOKEN to the same key to offer DeepSeek models, research and search",
    );
  }
  if (config.anthropic !== null && env.ANTHROPIC_CUSTOM_HEADERS?.trim()) {
    warnings.push(
      "ANTHROPIC_CUSTOM_HEADERS is set: the Anthropic SDK adds its headers to every request, after WILLY_ANTHROPIC_API_TOKEN; unset it",
    );
  }
  return warnings;
}
