import Anthropic from "@anthropic-ai/sdk";
import { type Capability, type ResearchUsage, truncate } from "@willy/shared";
import { modelCapability } from "@willy/shared/engine";
import { type Logger, silentLogger } from "@willy/shared/log";
import type { Cooldowns } from "../cooldowns";
import { createLimiter, type Limiter, nextMidnightUtc } from "../net/limits";
import { CapabilityUnavailable, QuotaExhausted } from "../quota";
import {
  JSON_INSTRUCTION,
  LlmOutputError,
  type LlmProvider,
  type ResearchRequest,
} from "./provider";
import { addUsage, askUntilSourced } from "./research-usage";
import { structuredSchema } from "./structured-schema";

const QUOTA = "llm:anthropic";
const BASE_URL = "https://api.anthropic.com";
const TIMEOUT_MS = 300_000;
const MAX_TOKENS = 16_000;
const MAX_ERROR_TEXT = 200;
const MAX_USES = 8;
const MAX_RESUMES = 3;
const SEARCH_FAMILIES = new Set(["claude-opus-5-5", "claude-sonnet-5-5"]);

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

type Block = Anthropic.ContentBlock;

const count = (value: unknown) =>
  typeof value === "number" && Number.isInteger(value) ? value : 0;

/** A response's usage as willy counts it: cache writes and reads are prompt tokens. */
function researchUsage(usage: Anthropic.Usage): ResearchUsage {
  const read = count(usage.cache_read_input_tokens);
  const serverToolUse = Object.fromEntries(
    Object.entries(usage.server_tool_use ?? {}).flatMap(([name, n]: [string, unknown]) =>
      typeof n === "number" && Number.isInteger(n) ? [[name, n]] : [],
    ),
  );
  return {
    promptTokens: count(usage.input_tokens) + count(usage.cache_creation_input_tokens) + read,
    cachedTokens: read,
    completionTokens: count(usage.output_tokens),
    serverToolUse,
  };
}

const isServerTool = (block: Block) =>
  block.type === "server_tool_use" || block.type.endsWith("_tool_result");

/** The text after the last server-tool block, and its web search citations as `url_citation` annotations over their blocks without trailing whitespace, in code points. */
function citedBrief(content: Block[]): { text: string; annotations: unknown[] } {
  const annotations: unknown[] = [];
  let text = "";
  let at = 0;
  for (const block of content.slice(content.findLastIndex(isServerTool) + 1)) {
    if (block.type !== "text") continue;
    const start = at;
    const end = start + [...block.text.trimEnd()].length;
    at += [...block.text].length;
    text += block.text;
    for (const c of block.citations ?? []) {
      if (c.type !== "web_search_result_location") continue;
      annotations.push({
        type: "url_citation",
        url_citation: { url: c.url, title: c.title ?? "", start_index: start, end_index: end },
      });
    }
  }
  return { text, annotations };
}

/** The web search results that came back as an error. */
const searchErrors = (content: Block[]) =>
  content.filter((b) => b.type === "web_search_tool_result" && !Array.isArray(b.content)).length;

/** The capability discovery offers for a model, or its plain id when it offers none. */
const modelCap = (model: string): Capability =>
  modelCapability("anthropic", model) ?? `llm:anthropic:${model}`;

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

/** Anthropic's Messages API through the official SDK: structured JSON answers and web-search research, with a cached system prompt. */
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
      return kind === "json"
        ? new QuotaExhausted(QUOTA, { reason: what })
        : new Error(`anthropic ${kind} ${what}`);
    }
    const { status } = err;
    const message = err.apiMessage ? redacted(err.apiMessage) : "";
    if (status === 401) return new QuotaExhausted(QUOTA, { rejectedKey: true });
    if (status === 403) return new CapabilityUnavailable(modelCap(model), "permission denied");
    if (status === 404) return new CapabilityUnavailable(modelCap(model), "model not found");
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
    if (status === 400 && /credit balance/i.test(err.apiMessage ?? "")) {
      return new QuotaExhausted(QUOTA, { reason: "credit balance too low" });
    }
    if (status === 529) {
      return new QuotaExhausted(QUOTA, { reason: "overloaded" });
    }
    if (status !== undefined && TRANSIENT.has(status) && kind === "json") {
      return new QuotaExhausted(QUOTA, { reason: `answered ${status}` });
    }
    return new Error(`anthropic answered ${status ?? "an error"}${message ? `: ${message}` : ""}`);
  };

  /** One research answer: the first request and up to three resumes of a paused turn, their content and usage together. */
  const researchOnce = async (
    req: ResearchRequest,
  ): Promise<{ text: string; annotations: unknown[]; usage: ResearchUsage }> => {
    const system: Anthropic.TextBlockParam[] = [
      { type: "text", text: req.system, cache_control: { type: "ephemeral" } },
    ];
    const tools: Anthropic.ToolUnion[] = [
      { type: "web_search_20260209", name: "web_search", max_uses: deps.maxUses ?? MAX_USES },
    ];
    const content: Block[] = [];
    let usage: ResearchUsage | undefined;
    for (let resume = 0; ; resume++) {
      if (deps.cooldowns.isCooling(QUOTA)) throw new QuotaExhausted(QUOTA);
      await deps.limiter.acquire(req.signal);
      let res: Anthropic.Message;
      try {
        res = await client.messages.create(
          {
            model: req.model,
            max_tokens: MAX_TOKENS,
            system,
            tools,
            messages: [
              { role: "user", content: req.prompt },
              ...(content.length > 0
                ? [
                    {
                      role: "assistant" as const,
                      content: content as Anthropic.ContentBlockParam[],
                    },
                  ]
                : []),
            ],
          },
          { signal: req.signal },
        );
      } catch (err) {
        if (req.signal.aborted) throw err;
        throw fail(err, req.model, "research");
      }
      deps.cooldowns.succeeded(QUOTA);
      deps.onUsage?.(res.usage);
      content.push(...res.content);
      usage = usage ? addUsage(usage, researchUsage(res.usage)) : researchUsage(res.usage);
      if (res.stop_reason === "refusal") {
        log.debug(
          { model: req.model, category: res.stop_details?.category ?? null },
          "model refused",
        );
        throw new LlmOutputError("model refused");
      }
      if (res.stop_reason === "pause_turn" && resume < MAX_RESUMES) continue;
      if (res.stop_reason === "max_tokens") {
        log.debug({ model: req.model, stop: "max_tokens" }, "research cut");
      }
      break;
    }
    const errors = searchErrors(content);
    if (errors > 0) log.debug({ model: req.model, searchErrors: errors }, "search errors");
    return { ...citedBrief(content), usage };
  };

  return {
    name: "anthropic",

    searchModels: (listed) => listed.filter((id) => SEARCH_FAMILIES.has(modelFamily(id))),

    research: (req) => askUntilSourced(() => researchOnce(req), log, req.model),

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
