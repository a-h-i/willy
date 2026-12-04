import { type Capability, truncate } from "@willy/shared";
import { z } from "zod";
import type { Cooldowns } from "../cooldowns";
import { createLimiter, type Limiter, nextMidnightUtc } from "../net/limits";
import { CapabilityUnavailable, QuotaExhausted } from "../quota";
import { LlmOutputError, type LlmProvider } from "./provider";

const QUOTA: Capability = "llm:openai";
const TIMEOUT_MS = 300_000;
const MAX_ERROR_TEXT = 200;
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
}

interface ErrorBody {
  error?: { message?: unknown; code?: unknown };
}

const MODEL_MISSING = /\bmodel\b.*\b(not exist|not found|does not exist|doesn't exist)\b/i;

const ModelsSchema = z.object({ data: z.array(z.object({ id: z.string() })) });

/** The worker's OpenAI-compatible limiter, its day ending at midnight UTC. */
export function createOpenAiLimiter(
  limits: { rpm: number | null; rpd: number | null },
  now?: () => Date,
): Limiter {
  return createLimiter({
    capability: QUOTA,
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

/** The OpenAI-compatible provider: `generateJson` in JSON mode, no tools; quota answers become `QuotaExhausted("llm:openai")`. */
export function openaiProvider(deps: OpenAiDeps): LlmProvider {
  const doFetch = deps.fetch ?? fetch;
  const now = deps.now ?? (() => new Date());
  const headers = { authorization: `Bearer ${deps.apiKey}` };

  const redacted = (message: string) =>
    truncate(message.replaceAll(deps.apiKey, "[redacted]").toWellFormed(), MAX_ERROR_TEXT);

  const unsupported = async (): Promise<never> => {
    throw new Error("openai: not supported");
  };

  /** Throws for a failed response: quota, a rejected key, a missing model, or an ordinary error. */
  const fail = async (res: Response, model: string): Promise<never> => {
    const body = (await res.json().catch(() => null)) as ErrorBody | null;
    const message = typeof body?.error?.message === "string" ? body.error.message : "";
    const { status } = res;
    if (status === 401 || status === 403) throw new QuotaExhausted(QUOTA, { rejectedKey: true });
    if (status === 429) {
      throw new QuotaExhausted(QUOTA, {
        retryAfter: retryAfterHeader(res.headers.get("Retry-After"), now()),
      });
    }
    if (status === 402) {
      throw new QuotaExhausted(QUOTA, message ? { reason: redacted(message) } : {});
    }
    if (status === 502 || status === 503 || status === 504) {
      throw new QuotaExhausted(QUOTA);
    }
    const code = body?.error?.code;
    if (
      status === 404 ||
      (status === 400 && (code === "model_not_found" || MODEL_MISSING.test(message)))
    ) {
      throw new CapabilityUnavailable(`llm:openai:${model}`, "model not found");
    }
    throw new Error(`openai answered ${status}${message ? `: ${redacted(message)}` : ""}`);
  };

  /** One chat completion; a blank answer that stopped normally is flagged so the caller may ask again. */
  const complete = async (
    req: Parameters<LlmProvider["generateJson"]>[0],
  ): Promise<{ text: string; blank: boolean }> => {
    if (deps.cooldowns.isCooling(QUOTA)) throw new QuotaExhausted(QUOTA);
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
        throw new QuotaExhausted(QUOTA);
      }
      throw err;
    }
    deps.cooldowns.succeeded(QUOTA);
    const choice = body.choices?.[0];
    const text = choice?.message?.content;
    if (typeof text !== "string") throw new LlmOutputError("model answered with no text");
    return { text, blank: text.trim() === "" && choice?.finish_reason === "stop" };
  };

  return {
    name: "openai",

    async listModels(signal) {
      const res = await doFetch(`${deps.baseUrl}/models`, { headers, signal, redirect: "error" });
      if (res.status === 401 || res.status === 403) {
        throw new QuotaExhausted(QUOTA, { rejectedKey: true });
      }
      if (!res.ok) throw new Error(`openai answered ${res.status} listing models`);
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
