import { z } from "zod";
import { createLimiter, nextMidnightUtc } from "../limits";
import { CapabilityUnavailable, QuotaExhausted } from "../quota";
import { truncate } from "../text";
import {
  type Connector,
  type ConnectorFactory,
  JSON_INSTRUCTION,
  type JsonRequest,
  LlmOutputError,
  type SearchSource,
} from "./provider";

const DEEPSEEK_URL = "https://api.deepseek.com";
const TIMEOUT_MS = 300_000;
const MAX_ERROR_TEXT = 200;

const DEEPSEEK_SEARCH_MODELS: readonly string[] = ["deepseek-flash"];
const SEARCH_MAX_TOKENS = 16_000;

const FENCE = /^```(?:json)?\s*\n([\s\S]*?)\n?```$/;

export interface OpenAiConfig {
  baseUrl: string;
  apiKey: string;
  limits: { rpm: number | null; rpd: number | null };
  fetch?: typeof fetch;
  now?: () => Date;
  timeoutMs?: number;
}

interface ErrorBody {
  error?: { message?: unknown; code?: unknown };
}

interface ChatBody {
  choices?: {
    message?: {
      content?: unknown;
      annotations?: unknown;
      server_tool_calls?: unknown;
    };
    finish_reason?: unknown;
  }[];
}

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/** The pages a DeepSeek search answer cites and the pages its searches returned, each url once. */
function searchSources(
  message: NonNullable<ChatBody["choices"]>[number]["message"],
): SearchSource[] {
  const sources = new Map<string, SearchSource>();
  const add = (url: unknown, title: unknown, quote?: unknown) => {
    if (typeof url !== "string" || url === "") return;
    const known = sources.get(url);
    const merged = {
      ...known,
      url,
      title: known?.title ?? str(title),
      quote: known?.quote ?? str(quote),
    };
    sources.set(url, {
      url,
      ...(merged.title && { title: merged.title }),
      ...(merged.quote && { quote: merged.quote }),
    });
  };
  const records = (value: unknown): Record<string, unknown>[] =>
    Array.isArray(value) ? value.filter((v) => v !== null && typeof v === "object") : [];
  for (const a of records(message?.annotations)) {
    const cite = (a.url_citation ?? {}) as Record<string, unknown>;
    add(cite.url, cite.title);
  }
  for (const step of records(message?.server_tool_calls)) {
    for (const call of records(step.calls)) {
      for (const source of records(call.sources)) add(source.url, source.title, source.snippet);
    }
  }
  return [...sources.values()];
}

const MODEL_MISSING = /\bmodel\b.*\b(not exist|not found|does not exist|doesn't exist)\b/i;

const ModelsSchema = z.object({ data: z.array(z.object({ id: z.string() })) });

/** Seconds or an HTTP date in a Retry-After header, as the time to retry at. */
function retryAfterHeader(header: string | null, now: Date): Date | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return new Date(now.getTime() + seconds * 1000);
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : new Date(at);
}

/** The JSON text of an answer, without one surrounding code fence. */
const unfenced = (text: string) => FENCE.exec(text.trim())?.[1] ?? text;

/** The OpenAI-compatible connector on any base URL: `generateJson` in JSON mode; quota answers become `QuotaExhausted("llm:openai")`. */
export const openaiConnector = (config: OpenAiConfig): ConnectorFactory =>
  compatibleConnector(config, { name: "openai", quota: "llm:openai" });

/** DeepSeek on its own API: `generateJson` in JSON mode, and `search` with `deepseek_web_search` on its search models; quota answers become `QuotaExhausted("llm:deepseek")`. */
export const deepseekConnector = (
  config: Omit<OpenAiConfig, "baseUrl"> & { baseUrl?: string },
): ConnectorFactory =>
  compatibleConnector(
    { ...config, baseUrl: config.baseUrl ?? DEEPSEEK_URL },
    { name: "deepseek", quota: "llm:deepseek", searchModels: DEEPSEEK_SEARCH_MODELS },
  );

/** A connector speaking the OpenAI chat completions API under `name`, cooling `quota`. */
const compatibleConnector =
  (
    deps: OpenAiConfig,
    {
      name,
      quota,
      searchModels,
    }: { name: string; quota: string; searchModels?: readonly string[] },
  ): ConnectorFactory =>
  ({ cooldowns }): Connector => {
    const limiter = createLimiter({
      capability: quota,
      rpm: deps.limits.rpm,
      rpd: deps.limits.rpd,
      resetAt: nextMidnightUtc,
      now: deps.now,
    });
    const doFetch = deps.fetch ?? fetch;
    const now = deps.now ?? (() => new Date());
    const headers = { authorization: `Bearer ${deps.apiKey}` };

    const redacted = (message: string) =>
      truncate(message.replaceAll(deps.apiKey, "[redacted]").toWellFormed(), MAX_ERROR_TEXT);

    /** Throws for a failed response: quota, a rejected key, a missing model, or an ordinary error. */
    const fail = async (res: Response, model: string): Promise<never> => {
      const body = (await res.json().catch(() => null)) as ErrorBody | null;
      const message = typeof body?.error?.message === "string" ? body.error.message : "";
      const { status } = res;
      if (status === 401 || status === 403) throw new QuotaExhausted(quota, { rejectedKey: true });
      if (status === 429) {
        throw new QuotaExhausted(quota, {
          retryAfter: retryAfterHeader(res.headers.get("Retry-After"), now()),
        });
      }
      if (status === 402) {
        throw new QuotaExhausted(quota, message ? { reason: redacted(message) } : {});
      }
      if (status === 502 || status === 503 || status === 504) {
        throw new QuotaExhausted(quota, { reason: `answered ${status}` });
      }
      const code = body?.error?.code;
      if (
        status === 404 ||
        (status === 400 && (code === "model_not_found" || MODEL_MISSING.test(message)))
      ) {
        throw new CapabilityUnavailable(`llm:${name}:${model}`, "model not found");
      }
      throw new Error(`${name} answered ${status}${message ? `: ${redacted(message)}` : ""}`);
    };

    /** One chat completion request: the parsed body of a 200 answer; a failed one throws as `fail` says. */
    const chat = async (
      signal: AbortSignal,
      model: string,
      payload: Record<string, unknown>,
    ): Promise<ChatBody> => {
      if (cooldowns.isCooling(quota)) throw new QuotaExhausted(quota);
      await limiter.acquire(signal);
      let body: ChatBody;
      try {
        const res = await doFetch(`${deps.baseUrl}/chat/completions`, {
          method: "POST",
          redirect: "error",
          headers: { ...headers, "content-type": "application/json" },
          signal: AbortSignal.any([signal, AbortSignal.timeout(deps.timeoutMs ?? TIMEOUT_MS)]),
          body: JSON.stringify({ model, stream: false, ...payload }),
        });
        if (!res.ok) return await fail(res, model);
        body = (await res.json()) as ChatBody;
      } catch (err) {
        if (signal.aborted || err instanceof QuotaExhausted) throw err;
        if (err instanceof DOMException && ["TimeoutError", "AbortError"].includes(err.name)) {
          throw new QuotaExhausted(quota, { reason: "timed out" });
        }
        throw err;
      }
      cooldowns.succeeded(quota);
      return body;
    };

    /** One chat completion; a blank answer that stopped normally is flagged so the caller may ask again. */
    const complete = async (req: JsonRequest): Promise<{ text: string; blank: boolean }> => {
      const body = await chat(req.signal, req.model, {
        temperature: req.temperature ?? 0,
        ...(req.thinking !== undefined && {
          thinking: { type: req.thinking ? "enabled" : "disabled" },
        }),
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content: `${req.system}\n\n${JSON_INSTRUCTION}\n${JSON.stringify(req.jsonSchema)}`,
          },
          { role: "user", content: req.prompt },
        ],
      });
      const choice = body.choices?.[0];
      const text = choice?.message?.content;
      if (typeof text !== "string") throw new LlmOutputError("model answered with no text");
      return { text, blank: text.trim() === "" && choice?.finish_reason === "stop" };
    };

    const searching: Pick<Connector, "searchModels" | "search"> = searchModels
      ? {
          searchModels: (listed) => searchModels.filter((m) => listed.includes(m)),
          async search(req) {
            const body = await chat(req.signal, req.model, {
              max_tokens: SEARCH_MAX_TOKENS,
              thinking: { type: "enabled" },
              tools: [{ type: "deepseek_web_search" }],
              messages: [
                { role: "system", content: req.system },
                { role: "user", content: req.prompt },
              ],
            });
            if (body.choices?.[0]?.finish_reason === "length") {
              throw new LlmOutputError("search answer cut at max_tokens");
            }
            const message = body.choices?.[0]?.message;
            return {
              text: typeof message?.content === "string" ? message.content : "",
              sources: searchSources(message),
            };
          },
        }
      : {};

    return {
      name,
      ...searching,

      async listModels(signal) {
        const res = await doFetch(`${deps.baseUrl}/models`, { headers, signal, redirect: "error" });
        if (res.status === 401 || res.status === 403) {
          throw new QuotaExhausted(quota, { rejectedKey: true });
        }
        if (!res.ok) throw new Error(`${name} answered ${res.status} listing models`);
        return ModelsSchema.parse(await res.json()).data.map((m) => m.id);
      },

      async generateJson(req) {
        let answer = await complete(req);
        if (answer.blank) answer = await complete(req);
        try {
          return JSON.parse(unfenced(answer.text));
        } catch {
          throw new LlmOutputError(
            `model output is not JSON: ${truncate(answer.text, MAX_ERROR_TEXT)}`,
          );
        }
      },
    };
  };
