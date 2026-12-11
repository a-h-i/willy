import Anthropic from "@anthropic-ai/sdk";
import { modelCapability } from "@willy/shared/engine";
import { createLimiter, nextMidnightUtc } from "../limits";
import { CapabilityUnavailable, QuotaExhausted } from "../quota";
import { truncate } from "../text";
import {
  type Connector,
  type ConnectorFactory,
  JSON_INSTRUCTION,
  LlmOutputError,
  type SearchSource,
} from "./provider";
import { structuredSchema } from "./structured-schema";

const QUOTA = "llm:anthropic";
const BASE_URL = "https://api.anthropic.com";
const TIMEOUT_MS = 300_000;
const MAX_TOKENS = 16_000;
const MAX_ERROR_TEXT = 200;
const MAX_SEARCHES = 8;
const MAX_RESUMES = 3;
const SEARCH_FAMILIES = new Set(["claude-opus-5-5", "claude-sonnet-5-5"]);

export interface AnthropicConfig {
  apiKey: string;
  limits: { rpm: number | null; rpd: number | null };
  baseURL?: string;
  timeoutMs?: number;
  now?: () => Date;
  /** Sees each response's usage as the API reports it. */
  onUsage?: (usage: Anthropic.Usage) => void;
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

/** The capability discovery offers for a model, or its plain id when it offers none. */
const modelCap = (model: string): string =>
  modelCapability("anthropic", model) ?? `llm:anthropic:${model}`;

/** A model id without a trailing `-YYYYMMDD` date. */
export const modelFamily = (id: string) => id.replace(/-\d{8}$/, "");

const isServerTool = (block: Anthropic.ContentBlock) =>
  block.type === "server_tool_use" || block.type.endsWith("_tool_result");

/** The text after the last server-tool block, and the pages it cites (with the cited passage) followed by the pages the searches returned. */
function searched(content: Anthropic.ContentBlock[]): { text: string; sources: SearchSource[] } {
  const sources = new Map<string, SearchSource>();
  const add = (source: SearchSource) => {
    if (!sources.has(source.url)) sources.set(source.url, source);
  };
  let text = "";
  for (const block of content.slice(content.findLastIndex(isServerTool) + 1)) {
    if (block.type !== "text") continue;
    text += block.text;
    for (const c of block.citations ?? []) {
      if (c.type !== "web_search_result_location") continue;
      add({
        url: c.url,
        ...(c.title && { title: c.title }),
        ...(c.cited_text && { quote: c.cited_text }),
      });
    }
  }
  for (const block of content) {
    if (block.type !== "web_search_tool_result" || !Array.isArray(block.content)) continue;
    for (const r of block.content) add({ url: r.url, ...(r.title && { title: r.title }) });
  }
  return { text, sources: [...sources.values()] };
}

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

/** Anthropic's Messages API through the official SDK: structured JSON answers with a cached system prompt. */
export const anthropicConnector =
  (deps: AnthropicConfig): ConnectorFactory =>
  ({ cooldowns, log }): Connector => {
    const client = new Anthropic({
      apiKey: deps.apiKey,
      authToken: null,
      baseURL: deps.baseURL ?? BASE_URL,
      maxRetries: 0,
      timeout: deps.timeoutMs ?? TIMEOUT_MS,
      logLevel: "off",
    });
    const limiter = createLimiter({
      capability: QUOTA,
      ...deps.limits,
      resetAt: nextMidnightUtc,
      now: deps.now,
    });
    const now = deps.now ?? (() => new Date());
    const effortSupported = new Map<string, boolean>();

    const redacted = (text: string) =>
      truncate(text.replaceAll(deps.apiKey, "[redacted]").toWellFormed(), MAX_ERROR_TEXT);

    /** The error a failed call throws: quota, a rejected key, an unavailable model, or an ordinary error. */
    const fail = (err: unknown, model: string): Error => {
      if (!(err instanceof Anthropic.APIError))
        return err instanceof Error ? err : new Error(String(err));
      if (err instanceof Anthropic.APIConnectionError) {
        const what =
          err instanceof Anthropic.APIConnectionTimeoutError ? "timed out" : "unreachable";
        return new QuotaExhausted(QUOTA, { reason: what });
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
      if (status !== undefined && TRANSIENT.has(status)) {
        return new QuotaExhausted(QUOTA, { reason: `answered ${status}` });
      }
      return new Error(
        `anthropic answered ${status ?? "an error"}${message ? `: ${message}` : ""}`,
      );
    };

    return {
      name: "anthropic",

      searchModels: (listed) => listed.filter((id) => SEARCH_FAMILIES.has(modelFamily(id))),

      async search(req) {
        const system = [
          {
            type: "text" as const,
            text: req.system,
            cache_control: { type: "ephemeral" as const },
          },
        ];
        const tools: Anthropic.ToolUnion[] = [
          { type: "web_search_20260318", name: "web_search", max_uses: MAX_SEARCHES },
        ];
        const content: Anthropic.ContentBlock[] = [];
        let container: string | undefined;
        for (let resume = 0; ; resume++) {
          if (cooldowns.isCooling(QUOTA)) throw new QuotaExhausted(QUOTA);
          await limiter.acquire(req.signal);
          let res: Anthropic.Message;
          try {
            res = await client.messages.create(
              {
                model: req.model,
                max_tokens: MAX_TOKENS,
                system,
                tools,
                ...(container && { container }),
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
            throw fail(err, req.model);
          }
          cooldowns.succeeded(QUOTA);
          deps.onUsage?.(res.usage);
          if (res.stop_reason === "refusal") {
            log.debug(
              { model: req.model, category: res.stop_details?.category ?? null },
              "model refused",
            );
            throw new LlmOutputError("model refused");
          }
          if (res.stop_reason === "max_tokens") {
            throw new LlmOutputError("answer cut at max_tokens");
          }
          content.push(...res.content);
          container = res.container?.id ?? container;
          if (res.stop_reason !== "pause_turn") return searched(content);
          if (resume >= MAX_RESUMES) throw new Error("the search is still paused after resuming");
        }
      },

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
          const status =
            err instanceof Anthropic.APIError ? (err.status ?? "an error") : "an error";
          throw new Error(`anthropic answered ${status} listing models`);
        }
        return ids;
      },

      async generateJson(req) {
        if (cooldowns.isCooling(QUOTA)) throw new QuotaExhausted(QUOTA);
        await limiter.acquire(req.signal);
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
          throw fail(err, req.model);
        }
        cooldowns.succeeded(QUOTA);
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
  };
