import { type Capability, parseBrief, type ResearchUsage, truncate } from "@willy/shared";
import { type Logger, silentLogger } from "@willy/shared/log";
import { z } from "zod";
import type { Cooldowns } from "../cooldowns";
import { createLimiter, type Limiter, nextMidnightUtc } from "../net/limits";
import { CapabilityUnavailable, QuotaExhausted } from "../quota";
import { LlmOutputError, type LlmProvider, type ResearchAnswer } from "./provider";

const DEEPSEEK_URL = "https://api.deepseek.com";
const DEEPSEEK_SEARCH_MODELS: readonly string[] = ["deepseek-flash"];
const TIMEOUT_MS = 300_000;
const MAX_ERROR_TEXT = 200;
const RESEARCH_MAX_TOKENS = 16_000;
const RESEARCH_ATTEMPTS = 4;

const JSON_INSTRUCTION = "Answer with one JSON object that matches this JSON Schema:";
const FENCE = /^```(?:json)?\s*\n([\s\S]*?)\n?```$/;

export interface OpenAiDeps {
  baseUrl: string;
  apiKey: string;
  limiter: Limiter;
  cooldowns: Cooldowns;
  fetch?: typeof fetch;
  now?: () => Date;
  timeoutMs?: number;
  log?: Logger;
}

interface ErrorBody {
  error?: { message?: unknown; code?: unknown };
}

const MODEL_MISSING = /\bmodel\b.*\b(not exist|not found|does not exist|doesn't exist)\b/i;

interface ResearchBody {
  choices?: { message?: { content?: unknown; annotations?: unknown } }[];
  usage?: {
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
    prompt_cache_hit_tokens?: unknown;
    server_tool_use?: Record<string, unknown>;
  };
}

const count = (value: unknown) =>
  typeof value === "number" && Number.isInteger(value) ? value : 0;

function researchUsage(usage: ResearchBody["usage"]): ResearchUsage {
  const serverToolUse = Object.fromEntries(
    Object.entries(usage?.server_tool_use ?? {}).flatMap(([name, n]) =>
      typeof n === "number" && Number.isInteger(n) ? [[name, n]] : [],
    ),
  );
  const cached = usage?.prompt_cache_hit_tokens;
  return {
    promptTokens: count(usage?.prompt_tokens),
    completionTokens: count(usage?.completion_tokens),
    ...(typeof cached === "number" && Number.isInteger(cached) && { cachedTokens: cached }),
    serverToolUse,
  };
}

/** Two research usages added up; cached tokens only when either reports them. */
function addUsage(a: ResearchUsage, b: ResearchUsage): ResearchUsage {
  const serverToolUse = { ...a.serverToolUse };
  for (const [name, n] of Object.entries(b.serverToolUse)) {
    serverToolUse[name] = (serverToolUse[name] ?? 0) + n;
  }
  const cached =
    a.cachedTokens === undefined && b.cachedTokens === undefined
      ? undefined
      : (a.cachedTokens ?? 0) + (b.cachedTokens ?? 0);
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    ...(cached !== undefined && { cachedTokens: cached }),
    serverToolUse,
  };
}

const ModelsSchema = z.object({ data: z.array(z.object({ id: z.string() })) });

/** The worker's limiter for an OpenAI-compatible provider's quota, its day ending at midnight UTC. */
export function createOpenAiLimiter(
  limits: { rpm: number | null; rpd: number | null },
  now?: () => Date,
  capability: Capability = "llm:openai",
): Limiter {
  return createLimiter({
    capability,
    rpm: limits.rpm,
    rpd: limits.rpd,
    resetAt: nextMidnightUtc,
    now,
  });
}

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

/** The OpenAI-compatible provider on any base URL: `generateJson` in JSON mode, no tools and no research; quota answers become `QuotaExhausted("llm:openai")`. */
export function openaiProvider(deps: OpenAiDeps): LlmProvider {
  return compatibleProvider(deps, { name: "openai", quota: "llm:openai" });
}

/** DeepSeek on its own API: `generateJson` in JSON mode, and research with `deepseek_web_search` on its search models; quota answers become `QuotaExhausted("llm:deepseek")`. */
export function deepseekProvider(
  deps: Omit<OpenAiDeps, "baseUrl"> & { baseUrl?: string },
): LlmProvider {
  return compatibleProvider(
    { ...deps, baseUrl: deps.baseUrl ?? DEEPSEEK_URL },
    { name: "deepseek", quota: "llm:deepseek", searchModels: DEEPSEEK_SEARCH_MODELS },
  );
}

/** A provider speaking the OpenAI chat completions API under `name`, cooling `quota`, researching only when it has search models. */
function compatibleProvider(
  deps: OpenAiDeps,
  {
    name,
    quota,
    searchModels,
  }: { name: string; quota: Capability; searchModels?: readonly string[] },
): LlmProvider {
  const doFetch = deps.fetch ?? fetch;
  const now = deps.now ?? (() => new Date());
  const headers = { authorization: `Bearer ${deps.apiKey}` };

  const redacted = (message: string) =>
    truncate(message.replaceAll(deps.apiKey, "[redacted]").toWellFormed(), MAX_ERROR_TEXT);

  const unsupported = async (): Promise<never> => {
    throw new Error(`${name}: not supported`);
  };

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
      throw new QuotaExhausted(quota);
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

  /** One chat completion; a blank answer that stopped normally is flagged so the caller may ask again. */
  const complete = async (
    req: Parameters<LlmProvider["generateJson"]>[0],
  ): Promise<{ text: string; blank: boolean }> => {
    if (deps.cooldowns.isCooling(quota)) throw new QuotaExhausted(quota);
    await deps.limiter.acquire(req.signal);
    let res: Response;
    let body: { choices?: { message?: { content?: unknown }; finish_reason?: unknown }[] };
    try {
      res = await doFetch(`${deps.baseUrl}/chat/completions`, {
        method: "POST",
        redirect: "error",
        headers: { ...headers, "content-type": "application/json" },
        signal: AbortSignal.any([req.signal, AbortSignal.timeout(deps.timeoutMs ?? TIMEOUT_MS)]),
        body: JSON.stringify({
          model: req.model,
          stream: false,
          temperature: req.options.temperature,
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
        }),
      });
      if (!res.ok) return await fail(res, req.model);
      body = (await res.json()) as typeof body;
    } catch (err) {
      if (req.signal.aborted || err instanceof QuotaExhausted) throw err;
      if (err instanceof DOMException && ["TimeoutError", "AbortError"].includes(err.name)) {
        throw new QuotaExhausted(quota);
      }
      throw err;
    }
    deps.cooldowns.succeeded(quota);
    const choice = body.choices?.[0];
    const text = choice?.message?.content;
    if (typeof text !== "string") throw new LlmOutputError("model answered with no text");
    return { text, blank: text.trim() === "" && choice?.finish_reason === "stop" };
  };

  /** One research completion; 5xx and timeouts are plain errors, quota answers are `QuotaExhausted`. */
  const researchOnce = async (
    req: Parameters<NonNullable<LlmProvider["research"]>>[0],
  ): Promise<{ text: string; annotations: unknown[]; usage: ResearchUsage }> => {
    if (deps.cooldowns.isCooling(quota)) throw new QuotaExhausted(quota);
    await deps.limiter.acquire(req.signal);
    let body: ResearchBody;
    try {
      const res = await doFetch(`${deps.baseUrl}/chat/completions`, {
        method: "POST",
        redirect: "error",
        headers: { ...headers, "content-type": "application/json" },
        signal: AbortSignal.any([req.signal, AbortSignal.timeout(deps.timeoutMs ?? TIMEOUT_MS)]),
        body: JSON.stringify({
          model: req.model,
          stream: false,
          max_tokens: RESEARCH_MAX_TOKENS,
          thinking: { type: "enabled" },
          tools: [{ type: "deepseek_web_search" }],
          messages: [
            { role: "system", content: req.system },
            { role: "user", content: req.prompt },
          ],
        }),
      });
      if (res.status >= 500) {
        const detail = ((await res.text().catch(() => "")) || "").trim();
        throw new Error(
          `${name} research answered ${res.status}${detail ? `: ${redacted(detail)}` : ""}`,
        );
      }
      if (!res.ok) return await fail(res, req.model);
      body = (await res.json()) as ResearchBody;
    } catch (err) {
      if (req.signal.aborted) throw err;
      if (err instanceof DOMException && ["TimeoutError", "AbortError"].includes(err.name)) {
        throw new Error(`${name} research timed out`);
      }
      throw err;
    }
    deps.cooldowns.succeeded(quota);
    const message = body.choices?.[0]?.message;
    return {
      text: typeof message?.content === "string" ? message.content : "",
      annotations: Array.isArray(message?.annotations) ? message.annotations : [],
      usage: researchUsage(body.usage),
    };
  };

  const searching: Pick<LlmProvider, "research" | "searchModels"> = searchModels
    ? {
        searchModels: (listed) => searchModels.filter((m) => listed.includes(m)),
        async research(req): Promise<ResearchAnswer> {
          const started = performance.now();
          let usage: ResearchUsage | undefined;
          for (let attempt = 0; attempt < RESEARCH_ATTEMPTS; attempt++) {
            const answer = await researchOnce(req);
            usage = usage ? addUsage(usage, answer.usage) : answer.usage;
            const brief = parseBrief(answer.text, answer.annotations);
            if (brief.sources.length === 0) continue;
            return { ...brief, usage, seconds: (performance.now() - started) / 1000 };
          }
          (deps.log ?? silentLogger).debug(
            { model: req.model, attempts: RESEARCH_ATTEMPTS, ...usage },
            "empty brief",
          );
          throw new Error("empty brief");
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

    generate: unsupported,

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
}
