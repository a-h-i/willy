import Anthropic from "@anthropic-ai/sdk";
import { truncate } from "@willy/shared";
import { type Logger, silentLogger } from "@willy/shared/log";
import type { Cooldowns } from "../cooldowns";
import { createLimiter, type Limiter, nextMidnightUtc } from "../net/limits";
import { CapabilityUnavailable, QuotaExhausted } from "../quota";
import { JSON_INSTRUCTION, LlmOutputError, type LlmProvider } from "./provider";
import { structuredSchema } from "./structured-schema";

const QUOTA = "llm:anthropic";
const BASE_URL = "https://api.anthropic.com";
const TIMEOUT_MS = 300_000;
const MAX_TOKENS = 16_000;
const MAX_ERROR_TEXT = 200;

export interface AnthropicDeps {
  apiKey: string;
  limiter: Limiter;
  cooldowns: Cooldowns;
  log?: Logger;
  baseURL?: string;
  timeoutMs?: number;
  now?: () => Date;
  /** The web search `max_uses` of one research call; 8 when absent. */
  maxUses?: number;
  /** Sees each response's usage as the API reports it. */
  onUsage?: (usage: Anthropic.Usage) => void;
}

/** The worker's limiter for `llm:anthropic`, its day ending at midnight UTC. */
export function createAnthropicLimiter(
  limits: { rpm: number | null; rpd: number | null },
  now?: () => Date,
): Limiter {
  return createLimiter({ capability: QUOTA, ...limits, resetAt: nextMidnightUtc, now });
}

/** The status an error type stands for, for an error that carries no status. */
const TYPE_STATUS: Partial<Record<string, number>> = {
  invalid_request_error: 400,
  authentication_error: 401,
  billing_error: 402,
  permission_error: 403,
  not_found_error: 404,
  request_too_large: 413,
  rate_limit_error: 429,
  api_error: 500,
  timeout_error: 504,
  overloaded_error: 529,
};

const TRANSIENT = new Set([500, 502, 503, 504, 529]);
const RATE_LIMITS = ["requests", "tokens", "input-tokens", "output-tokens"] as const;

/** Seconds or an HTTP date in a Retry-After header, as the time to retry at. */
function retryAfterHeader(header: string | null | undefined, now: Date): Date | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return new Date(now.getTime() + seconds * 1000);
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : new Date(at);
}

/** The latest reset among the rate limits with nothing remaining. */
function exhaustedReset(headers: Headers | undefined): Date | undefined {
  let latest: number | undefined;
  for (const limit of RATE_LIMITS) {
    if (headers?.get(`anthropic-ratelimit-${limit}-remaining`) !== "0") continue;
    const at = Date.parse(headers.get(`anthropic-ratelimit-${limit}-reset`) ?? "");
    if (!Number.isNaN(at) && (latest === undefined || at > latest)) latest = at;
  }
  return latest === undefined ? undefined : new Date(latest);
}

/** A model id without a trailing `-YYYYMMDD` date. */
export const modelFamily = (id: string) => id.replace(/-\d{8}$/, "");

type ThinkingOff = Pick<Anthropic.MessageCreateParamsNonStreaming, "thinking"> & {
  effort?: "low";
};

/** The `thinking` and effort that turn a model's thinking off, or as far down as it goes. */
function thinkingOff(id: string, effortSupported: ReadonlyMap<string, boolean>): ThinkingOff {
  const family = modelFamily(id);
  if (family === "claude-opus-5-5" || /^claude-(fable|mythos)-5/.test(family)) {
    return { effort: "low" };
  }
  if (family === "claude-sonnet-5-5") return { thinking: { type: "between_tools" }, effort: "low" };
  if (family === "claude-haiku-5-5" || family === "claude-opus-5") {
    return { thinking: { type: "disabled" }, effort: "low" };
  }
  return effortSupported.get(id) ? { effort: "low" } : {};
}

/** Anthropic's Messages API through the official SDK: `generateJson` with structured outputs and a cached system prompt. */
export function anthropicProvider(deps: AnthropicDeps): LlmProvider {
  const client = new Anthropic({
    apiKey: deps.apiKey,
    authToken: null,
    baseURL: deps.baseURL ?? BASE_URL,
    maxRetries: 0,
    timeout: deps.timeoutMs ?? TIMEOUT_MS,
    logLevel: "off",
  });
  const log = deps.log ?? silentLogger;
  const now = deps.now ?? (() => new Date());
  const effortSupported = new Map<string, boolean>();

  const redacted = (text: string) =>
    truncate(text.replaceAll(deps.apiKey, "[redacted]").toWellFormed(), MAX_ERROR_TEXT);

  /** The error a failed call throws: quota, a rejected key, an unavailable model, or an ordinary error. */
  const fail = (err: unknown, model: string, kind: "json" | "research"): Error => {
    if (!(err instanceof Anthropic.APIError))
      return err instanceof Error ? err : new Error(String(err));
    if (err instanceof Anthropic.APIConnectionError) {
      const what = err instanceof Anthropic.APIConnectionTimeoutError ? "timed out" : "unreachable";
      return kind === "json" ? new QuotaExhausted(QUOTA) : new Error(`anthropic ${kind} ${what}`);
    }
    const status = err.status ?? (err.type ? TYPE_STATUS[err.type] : undefined);
    const message = err.apiMessage ? redacted(err.apiMessage) : "";
    if (status === 401) return new QuotaExhausted(QUOTA, { rejectedKey: true });
    if (status === 403) {
      return new CapabilityUnavailable(`llm:anthropic:${model}`, "permission denied");
    }
    if (status === 404) {
      return new CapabilityUnavailable(`llm:anthropic:${model}`, "model not found");
    }
    if (status === 429 && err.errorCode === "enforced_spend_limit_reached") {
      return new QuotaExhausted(QUOTA, { reason: "monthly spend cap" });
    }
    if (status === 429) {
      return new QuotaExhausted(QUOTA, {
        retryAfter:
          retryAfterHeader(err.headers?.get("retry-after"), now()) ?? exhaustedReset(err.headers),
      });
    }
    if (status === 402) return new QuotaExhausted(QUOTA, message ? { reason: message } : {});
    if (status !== undefined && TRANSIENT.has(status) && kind === "json") {
      return new QuotaExhausted(QUOTA);
    }
    return new Error(`anthropic answered ${status ?? "an error"}${message ? `: ${message}` : ""}`);
  };

  return {
    name: "anthropic",

    async listModels(signal) {
      const ids: string[] = [];
      try {
        for await (const model of client.models.list({}, { signal })) {
          if (!model.capabilities?.structured_outputs.supported) continue;
          effortSupported.set(model.id, model.capabilities.effort.supported);
          ids.push(model.id);
        }
      } catch (err) {
        if (signal.aborted) throw err;
        if (err instanceof Anthropic.AuthenticationError) {
          throw new QuotaExhausted(QUOTA, { rejectedKey: true });
        }
        const status = err instanceof Anthropic.APIError ? (err.status ?? "an error") : "an error";
        throw new Error(`anthropic answered ${status} listing models`);
      }
      return ids;
    },

    async generate() {
      throw new Error("anthropic: not supported");
    },

    async generateJson(req) {
      if (deps.cooldowns.isCooling(QUOTA)) throw new QuotaExhausted(QUOTA);
      await deps.limiter.acquire(req.signal);
      const { effort, thinking } =
        req.thinking === false ? thinkingOff(req.model, effortSupported) : {};
      let res: Anthropic.Message;
      try {
        res = await client.messages.create(
          {
            model: req.model,
            max_tokens: MAX_TOKENS,
            system: [{ type: "text", text: req.system, cache_control: { type: "ephemeral" } }],
            messages: [
              {
                role: "user",
                content: `${req.prompt}\n\n${JSON_INSTRUCTION}\n${JSON.stringify(req.jsonSchema)}`,
              },
            ],
            output_config: {
              format: { type: "json_schema", schema: structuredSchema(req.jsonSchema) },
              ...(effort && { effort }),
            },
            ...(thinking && { thinking }),
          },
          { signal: req.signal },
        );
      } catch (err) {
        if (req.signal.aborted) throw err;
        throw fail(err, req.model, "json");
      }
      deps.cooldowns.succeeded(QUOTA);
      deps.onUsage?.(res.usage);
      if (res.stop_reason === "refusal") {
        log.debug(
          { model: req.model, category: res.stop_details?.category ?? null },
          "model refused",
        );
        throw new LlmOutputError("model refused");
      }
      if (res.stop_reason === "max_tokens") throw new LlmOutputError("answer cut at max_tokens");
      const texts = res.content.flatMap((block) => (block.type === "text" ? [block.text] : []));
      if (texts.length === 0) throw new LlmOutputError("model answered with no text");
      const text = texts.join("");
      try {
        return JSON.parse(text);
      } catch {
        throw new LlmOutputError(`model output is not JSON: ${truncate(text, MAX_ERROR_TEXT)}`);
      }
    },
  };
}
