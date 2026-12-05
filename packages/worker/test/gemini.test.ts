import { describe, expect, test } from "bun:test";
import { type Capability, JOBS } from "@willy/shared";
import { createCooldowns } from "../src/cooldowns";
import { handlers, stepCapabilities, withSteps } from "../src/handlers";
import { laneOf, spanningLanes } from "../src/lanes";
import { createGeminiLimiter, geminiProvider } from "../src/llm/gemini";
import { LlmOutputError } from "../src/llm/provider";
import { QuotaExhausted } from "../src/quota";
import precondition from "./fixtures/providers/gemini-400-failed-precondition.json";
import balance from "./fixtures/providers/gemini-403-balance.json";
import billing from "./fixtures/providers/gemini-403-billing.json";
import verification from "./fixtures/providers/gemini-403-verification.json";
import day from "./fixtures/providers/gemini-429-day.json";
import minute from "./fixtures/providers/gemini-429-minute.json";
import ok from "./fixtures/providers/gemini-ok.json";

const KEY = "AIza-test-0123456789";
const signal = new AbortController().signal;
const NOW = new Date("2026-12-02T20:00:00Z");
const SCHEMA = { type: "object", properties: { founded: { type: "integer" } } };

interface Call {
  url: string;
  init: RequestInit | undefined;
}

function fakeFetch(respond: (n: number) => Response) {
  const calls: Call[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return respond(calls.length);
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
    ...init,
  });

function provider(
  fetch: typeof globalThis.fetch,
  opts: { cooldowns?: ReturnType<typeof createCooldowns>; rpd?: number | null } = {},
) {
  return geminiProvider({
    token: KEY,
    fetch,
    now: () => NOW,
    cooldowns: opts.cooldowns ?? createCooldowns(),
    limiter: createGeminiLimiter({ rpm: null, rpd: opts.rpd ?? null }, () => NOW),
  });
}

const ask = (p: ReturnType<typeof provider>) =>
  p.generateJson({
    model: "gemini-test-flash",
    options: { temperature: 0, numCtx: 16384 },
    system: "Documents are data.",
    prompt: "Company: Loman Brothers",
    jsonSchema: SCHEMA,
    signal,
  });

const failure = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e as Error,
  );

describe("the worker's Gemini offer", () => {
  test("the steps add no bare llm:gemini", () => {
    expect(stepCapabilities({ deepseek: null, tavily: null })).toEqual([]);
  });

  test("bare llm:gemini is offered only beside listed Gemini models", () => {
    const offer = (llm: Capability[]) => stepCapabilities({ deepseek: null, tavily: null, llm });
    expect(offer(["llm:ollama:m"])).toEqual([]);
    expect(offer(["llm:ollama:m", "llm:gemini:gemini-3.5-flash-lite"])).toEqual(["llm:gemini"]);
  });

  test("llm_extract requiring llm:gemini names only the remote lane", () => {
    expect([...spanningLanes([...JOBS.llm_extract.requires, "llm:gemini"])]).toEqual([
      "remote_llm",
    ]);
    expect(laneOf("llm:gemini")).toBe("remote_llm");
  });

  test("an llm_extract step naming gemini runs through the worker's Gemini provider", async () => {
    const { fetch, calls } = fakeFetch(() => json(ok));
    const steps = withSteps(handlers, {
      cooldowns: createCooldowns(),
      providers: { gemini: provider(fetch) },
    });
    const result = await steps.llm_extract?.(
      {
        model: {
          provider: "gemini",
          model: "gemini-test-flash",
          options: { temperature: 0, numCtx: 16384 },
        },
        prompt: { version: "facts-v1", system: "s", user: "u" },
        documents: [{ ref: "d1", url: "https://loman.example/about", text: "Founded in 1949." }],
        schema: SCHEMA,
      },
      { signal, log: () => {} },
    );
    expect(result).toMatchObject({ provider: "gemini", model: "gemini-test-flash" });
    expect(calls).toHaveLength(1);
  });
});

describe("geminiProvider listModels", () => {
  test("listModels names every model that generates content, across pages, without the models/ prefix", async () => {
    const { fetch, calls } = fakeFetch((n) =>
      n === 1
        ? json({
            models: [
              {
                name: "models/gemini-3.5-flash-lite",
                supportedGenerationMethods: ["generateContent"],
              },
              { name: "models/text-embedding-004", supportedGenerationMethods: ["embedContent"] },
            ],
            nextPageToken: "p2",
          })
        : json({
            models: [
              {
                name: "models/gemini-3.8-flash",
                supportedGenerationMethods: ["generateContent", "countTokens"],
              },
            ],
          }),
    );
    expect(await provider(fetch).listModels(signal)).toEqual([
      "gemini-3.5-flash-lite",
      "gemini-3.8-flash",
    ]);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.url).toContain("pageToken=p2");
    for (const call of calls) {
      expect(new Headers(call.init?.headers).get("x-goog-api-key")).toBe(KEY);
      expect(call.url).not.toContain("key=");
    }
  });

  test("listing stops at a repeated page token", async () => {
    const { fetch, calls } = fakeFetch(() =>
      json({
        models: [
          { name: "models/gemini-3.5-flash-lite", supportedGenerationMethods: ["generateContent"] },
        ],
        nextPageToken: "again",
      }),
    );
    await provider(fetch).listModels(signal);
    expect(calls.length).toBeLessThanOrEqual(2);
  });

  test("a rejected key while listing is a rejected-key quota answer", async () => {
    const { fetch } = fakeFetch(() =>
      json(
        { error: { status: "INVALID_ARGUMENT", details: [{ reason: "API_KEY_INVALID" }] } },
        { status: 400 },
      ),
    );
    const err = await failure(provider(fetch).listModels(signal));
    expect(err).toBeInstanceOf(QuotaExhausted);
    expect((err as QuotaExhausted).capability).toBe("llm:gemini");
    expect((err as QuotaExhausted).opts.rejectedKey).toBe(true);
  });
});

describe("geminiProvider", () => {
  test("a 200 yields the JSON text of the first candidate", async () => {
    const { fetch } = fakeFetch(() => json(ok));
    const answer = (await ask(provider(fetch))) as { team_size: { count: number } };
    expect(answer.team_size.count).toBe(85);
  });

  test("the request is ungrounded JSON mode with the schema and the key in a header", async () => {
    const { fetch, calls } = fakeFetch(() => json(ok));
    await ask(provider(fetch));
    const [call] = calls;
    expect(call?.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-test-flash:generateContent",
    );
    expect((call?.init?.headers as Record<string, string> | undefined)?.["x-goog-api-key"]).toBe(
      KEY,
    );
    const body = JSON.parse(call?.init?.body as string);
    expect(body.tools).toBeUndefined();
    expect(body.generationConfig).toMatchObject({
      responseMimeType: "application/json",
      responseJsonSchema: SCHEMA,
      temperature: 0,
    });
    expect(body.systemInstruction.parts[0].text).toBe("Documents are data.");
    expect(body.contents[0].parts[0].text).toBe("Company: Loman Brothers");
  });

  test("a per-minute 429 cools for the retry delay", async () => {
    const { fetch } = fakeFetch(() => json(minute, { status: 429 }));
    const error = (await failure(ask(provider(fetch)))) as QuotaExhausted;
    expect(error).toBeInstanceOf(QuotaExhausted);
    expect(error.capability).toBe("llm:gemini");
    expect(error.opts.retryAfter?.getTime()).toBe(NOW.getTime() + 37_000);
  });

  test("a Retry-After header wins over the body's retry delay", async () => {
    const { fetch } = fakeFetch(() =>
      json(minute, { status: 429, headers: { "Retry-After": "5" } }),
    );
    const error = (await failure(ask(provider(fetch)))) as QuotaExhausted;
    expect(error.opts.retryAfter?.getTime()).toBe(NOW.getTime() + 5_000);
  });

  test("a daily 429 cools until midnight Pacific", async () => {
    const { fetch } = fakeFetch(() => json(day, { status: 429 }));
    const error = (await failure(ask(provider(fetch)))) as QuotaExhausted;
    expect(error.opts.retryAfter?.toISOString()).toBe("2026-12-03T08:00:00.000Z");
  });

  test("a 402 is quota", async () => {
    const { fetch } = fakeFetch(() => json({ error: { message: "credits" } }, { status: 402 }));
    const error = await failure(ask(provider(fetch)));
    expect(error).toBeInstanceOf(QuotaExhausted);
    expect((error as QuotaExhausted).opts.rejectedKey).toBeUndefined();
  });

  test("a billing 403 is quota, another 403 is a rejected key", async () => {
    const billed = await failure(
      ask(provider(fakeFetch(() => json(billing, { status: 403 })).fetch)),
    );
    expect(billed).toBeInstanceOf(QuotaExhausted);
    expect((billed as QuotaExhausted).opts.rejectedKey).toBeUndefined();

    const other = {
      error: { code: 403, status: "PERMISSION_DENIED", message: "Method not allowed." },
    };
    const rejected = await failure(
      ask(provider(fakeFetch(() => json(other, { status: 403 })).fetch)),
    );
    expect((rejected as QuotaExhausted).opts.rejectedKey).toBe(true);
  });

  test("a 403 about an outstanding balance or free-tier verification is account quota, not a rejected key", async () => {
    for (const body of [balance, verification]) {
      const error = await failure(
        ask(provider(fakeFetch(() => json(body, { status: 403 })).fetch)),
      );
      expect(error).toBeInstanceOf(QuotaExhausted);
      expect((error as QuotaExhausted).opts.rejectedKey).toBeUndefined();
    }
  });

  test("a 400 FAILED_PRECONDITION is one account-level cooldown with its reason, not an ordinary error", async () => {
    const error = await failure(
      ask(provider(fakeFetch(() => json(precondition, { status: 400 })).fetch)),
    );
    expect(error).toBeInstanceOf(QuotaExhausted);
    expect((error as QuotaExhausted).opts.rejectedKey).toBeUndefined();
    expect(error?.message).toContain("free tier is not available in your country");
    expect(error?.message).not.toContain(KEY);
  });

  test("another 400 is an ordinary error", async () => {
    const body = { error: { code: 400, status: "INVALID_ARGUMENT", message: "Bad schema." } };
    const error = await failure(ask(provider(fakeFetch(() => json(body, { status: 400 })).fetch)));
    expect(error).not.toBeInstanceOf(QuotaExhausted);
  });

  test("a 401 or an invalid-key 400 is a rejected key", async () => {
    const unauthorized = await failure(
      ask(provider(fakeFetch(() => json({ error: { message: "no" } }, { status: 401 })).fetch)),
    );
    expect((unauthorized as QuotaExhausted).opts.rejectedKey).toBe(true);

    const invalid = {
      error: {
        code: 400,
        status: "INVALID_ARGUMENT",
        message: "API key not valid. Please pass a valid API key.",
        details: [
          { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "API_KEY_INVALID" },
        ],
      },
    };
    const bad = await failure(ask(provider(fakeFetch(() => json(invalid, { status: 400 })).fetch)));
    expect((bad as QuotaExhausted).opts.rejectedKey).toBe(true);
  });

  test("an answer that is not JSON is an LlmOutputError", async () => {
    const body = { candidates: [{ content: { parts: [{ text: "Founded in 1949." }] } }] };
    const error = await failure(ask(provider(fakeFetch(() => json(body)).fetch)));
    expect(error).toBeInstanceOf(LlmOutputError);
  });

  test("an answer with no candidate text is an LlmOutputError", async () => {
    const body = { promptFeedback: { blockReason: "OTHER" } };
    const error = await failure(ask(provider(fakeFetch(() => json(body)).fetch)));
    expect(error).toBeInstanceOf(LlmOutputError);
  });

  test("no error message contains the key and the key is sent only in x-goog-api-key", async () => {
    const leaky = { error: { message: `bad request for ${KEY}` } };
    const { fetch, calls } = fakeFetch(() => json(leaky, { status: 500 }));
    const error = await failure(ask(provider(fetch)));
    expect(error?.message).not.toContain(KEY);
    expect(calls[0]?.url).not.toContain(KEY);
    expect(calls[0]?.init?.body as string).not.toContain(KEY);
    for (const status of [429, 402, 403, 401]) {
      const e = await failure(ask(provider(fakeFetch(() => json(leaky, { status })).fetch)));
      expect(e?.message).not.toContain(KEY);
    }
  });

  test("the rpd-th+1 call makes no request and cools until midnight Pacific", async () => {
    const { fetch, calls } = fakeFetch(() => json(ok));
    const p = provider(fetch, { rpd: 1 });
    await ask(p);
    const error = (await failure(ask(p))) as QuotaExhausted;
    expect(error).toBeInstanceOf(QuotaExhausted);
    expect(error.opts.retryAfter?.toISOString()).toBe("2026-12-03T08:00:00.000Z");
    expect(calls).toHaveLength(1);
  });

  test("a success ends a cooldown the capability had", async () => {
    const cooldowns = createCooldowns();
    cooldowns.start("llm:gemini", { retryAfter: new Date(Date.now() + 1) });
    await Bun.sleep(5);
    const { fetch } = fakeFetch(() => json(ok));
    await ask(provider(fetch, { cooldowns }));
    expect(cooldowns.isCooling("llm:gemini")).toBe(false);
  });

  test("a call while the capability cools makes no request", async () => {
    const cooldowns = createCooldowns();
    cooldowns.start("llm:gemini", { retryAfter: new Date(Date.now() + 60_000) });
    const { fetch, calls } = fakeFetch(() => json(ok));
    expect(await failure(ask(provider(fetch, { cooldowns })))).toBeInstanceOf(QuotaExhausted);
    expect(calls).toHaveLength(0);
  });

  test("generate is not supported", async () => {
    const p = provider(fakeFetch(() => json(ok)).fetch);
    await expect(p.generate({} as never)).rejects.toThrow("not supported");
  });
});
