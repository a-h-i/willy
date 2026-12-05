import { type Capability, truncate } from "@willy/shared";
import type { Cooldowns } from "../cooldowns";
import { createLimiter, type Limiter, nextMidnightPacific } from "../net/limits";
import { QuotaExhausted } from "../quota";
import { LlmOutputError, type LlmProvider } from "./provider";

const ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/models";
const QUOTA: Capability = "llm:gemini";
const TIMEOUT_MS = 300_000;
const BILLING = /billing|payment|free tier|outstanding|balance|denied access|verification/i;
const ACCOUNT_REASON = /billing|free_tier|verification/i;
const MAX_ERROR_TEXT = 200;
const MAX_PAGES = 50;

export interface GeminiDeps {
  token: string;
  limiter: Limiter;
  cooldowns: Cooldowns;
  fetch?: typeof fetch;
  now?: () => Date;
}

interface ErrorDetail {
  "@type"?: string;
  retryDelay?: unknown;
  reason?: unknown;
  violations?: { quotaId?: unknown }[];
}

interface ErrorBody {
  error?: { message?: unknown; status?: unknown; details?: ErrorDetail[] };
}

/** The worker's Gemini limiter, its day ending at midnight Pacific. */
export function createGeminiLimiter(
  limits: { rpm: number | null; rpd: number | null },
  now?: () => Date,
): Limiter {
  return createLimiter({ capability: QUOTA, ...limits, resetAt: nextMidnightPacific, now });
}

/** Seconds or an HTTP date in a Retry-After header, as the time to retry at. */
function retryAfterHeader(header: string | null, now: Date): Date | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return new Date(now.getTime() + seconds * 1000);
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : new Date(at);
}

/** A `RetryInfo` delay such as `"37s"` as the time to retry at. */
function retryInfo(details: ErrorDetail[], now: Date): Date | undefined {
  const delay = details.find((d) => d["@type"]?.endsWith("RetryInfo"))?.retryDelay;
  const seconds = typeof delay === "string" ? /^(\d+(?:\.\d+)?)s$/.exec(delay)?.[1] : undefined;
  return seconds === undefined ? undefined : new Date(now.getTime() + Number(seconds) * 1000);
}

const isDaily = (details: ErrorDetail[]) =>
  details.some((d) => d.violations?.some((v) => /perday/i.test(String(v.quotaId))));

const isInvalidKey = (details: ErrorDetail[]) =>
  details.some((d) => d.reason === "API_KEY_INVALID");

const isAccountRefusal = (message: string, details: ErrorDetail[]) =>
  BILLING.test(message) || details.some((d) => ACCOUNT_REASON.test(String(d.reason)));

/** The provider's error text, without the key. */
function errorText(body: ErrorBody | null, token: string): string {
  const message = body?.error?.message;
  if (typeof message !== "string") return "";
  return `: ${truncate(message.replaceAll(token, "[redacted]").toWellFormed(), MAX_ERROR_TEXT)}`;
}

/** The JSON-mode Gemini provider: `listModels` and `generateJson`, no tools; quota answers become `QuotaExhausted("llm:gemini")`. */
export function geminiProvider(deps: GeminiDeps): LlmProvider {
  const doFetch = deps.fetch ?? fetch;
  const now = deps.now ?? (() => new Date());

  const unsupported = async (): Promise<never> => {
    throw new Error("gemini: not supported");
  };

  /** Throws for a failed response: quota, a rejected key, or an ordinary error. */
  const fail = async (res: Response): Promise<never> => {
    const body = (await res.json().catch(() => null)) as ErrorBody | null;
    const details = body?.error?.details ?? [];
    const message = String(body?.error?.message ?? "");
    const at = now();
    const { status } = res;
    if (status === 401 || (status === 400 && isInvalidKey(details))) {
      throw new QuotaExhausted(QUOTA, { rejectedKey: true });
    }
    if (status === 400 && body?.error?.status === "FAILED_PRECONDITION") {
      throw new QuotaExhausted(QUOTA, { reason: errorText(body, deps.token).slice(2) });
    }
    if (status === 403 && !isAccountRefusal(message, details)) {
      throw new QuotaExhausted(QUOTA, { rejectedKey: true });
    }
    if (status === 429 || status === 402 || status === 403) {
      const retryAfter = isDaily(details)
        ? nextMidnightPacific(at)
        : (retryAfterHeader(res.headers.get("Retry-After"), at) ?? retryInfo(details, at));
      throw new QuotaExhausted(QUOTA, { retryAfter });
    }
    throw new Error(`gemini answered ${status}${errorText(body, deps.token)}`);
  };

  return {
    name: "gemini",

    async listModels(signal) {
      const names: string[] = [];
      const seen = new Set<string>();
      let pageToken: string | undefined;
      do {
        const url = new URL(ENDPOINT);
        url.searchParams.set("pageSize", "1000");
        if (pageToken) url.searchParams.set("pageToken", pageToken);
        const res = await doFetch(url, {
          redirect: "error",
          headers: { "x-goog-api-key": deps.token },
          signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
        });
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as ErrorBody | null;
          const rejected =
            res.status === 401 ||
            res.status === 403 ||
            (res.status === 400 && isInvalidKey(body?.error?.details ?? []));
          if (rejected) throw new QuotaExhausted(QUOTA, { rejectedKey: true });
          throw new Error(`gemini answered ${res.status} listing models`);
        }
        const page = (await res.json()) as {
          models?: { name?: string; supportedGenerationMethods?: string[] }[];
          nextPageToken?: string;
        };
        for (const m of page.models ?? []) {
          if (m.name && m.supportedGenerationMethods?.includes("generateContent")) {
            names.push(m.name.replace(/^models\//, ""));
          }
        }
        pageToken = page.nextPageToken || undefined;
        if (pageToken && seen.has(pageToken)) break;
        if (pageToken) seen.add(pageToken);
      } while (pageToken && seen.size < MAX_PAGES);
      return names;
    },
    generate: unsupported,

    async generateJson(req) {
      if (deps.cooldowns.isCooling(QUOTA)) throw new QuotaExhausted(QUOTA);
      await deps.limiter.acquire(req.signal);
      const res = await doFetch(`${ENDPOINT}/${encodeURIComponent(req.model)}:generateContent`, {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/json", "x-goog-api-key": deps.token },
        signal: AbortSignal.any([req.signal, AbortSignal.timeout(TIMEOUT_MS)]),
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: req.system }] },
          contents: [{ role: "user", parts: [{ text: req.prompt }] }],
          generationConfig: {
            responseMimeType: "application/json",
            responseJsonSchema: req.jsonSchema,
            temperature: req.options.temperature,
          },
        }),
      });
      if (!res.ok) return fail(res);
      deps.cooldowns.succeeded(QUOTA);
      const body = (await res.json()) as {
        candidates?: { content?: { parts?: { text?: unknown }[] } }[];
      };
      const text = body.candidates?.[0]?.content?.parts?.find((p) => typeof p.text === "string")
        ?.text as string | undefined;
      if (text === undefined) throw new LlmOutputError("model answered with no text");
      try {
        return JSON.parse(text);
      } catch {
        throw new LlmOutputError(`model output is not JSON: ${truncate(text, MAX_ERROR_TEXT)}`);
      }
    },
  };
}
