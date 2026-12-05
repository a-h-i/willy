import { afterEach, describe, expect, test } from "bun:test";
import type { LlmRequest } from "@willy/shared";
import { createLogger, type Logger } from "@willy/shared/log";
import { createCooldowns } from "../src/cooldowns";
import { withSteps } from "../src/handlers";
import { withQualifyFit } from "../src/handlers/qualify-fit";
import { discoverLlm } from "../src/llm/capabilities";
import { createOpenAiLimiter, deepseekProvider, openaiProvider } from "../src/llm/openai";
import { LlmOutputError } from "../src/llm/provider";
import { CapabilityUnavailable, QuotaExhausted } from "../src/quota";
import { startupReports } from "../src/report";
import { FinalFailure } from "../src/retry";

const KEY = "sk-test-secret";
const SCHEMA = { type: "object", properties: { score: { type: "integer" } } };
const NOW = new Date("2026-12-04T10:00:00Z");

interface Seen {
  method: string;
  path: string;
  headers: Headers;
  body: unknown;
}

let server: ReturnType<typeof Bun.serve> | undefined;
afterEach(() => {
  server?.stop(true);
  server = undefined;
});

/** A fake OpenAI-compatible server answering what `answer` returns, recording what it saw. */
function fake(answer: (seen: Seen) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const text = await req.text();
      const entry: Seen = {
        method: req.method,
        path: new URL(req.url).pathname,
        headers: req.headers,
        body: text ? JSON.parse(text) : null,
      };
      seen.push(entry);
      return answer(entry);
    },
  });
  return { seen, baseUrl: `http://127.0.0.1:${server.port}/v1` };
}

const completion = (content: string | null) =>
  Response.json({ choices: [{ message: { content } }] });

const blank = (finish: string) =>
  Response.json({ choices: [{ message: { content: "  \n" }, finish_reason: finish }] });

function setup(
  answer: (seen: Seen) => Response | Promise<Response>,
  extra: { rpd?: number; timeoutMs?: number; cooldowns?: ReturnType<typeof createCooldowns> } = {},
) {
  const { seen, baseUrl } = fake(answer);
  const cooldowns = extra.cooldowns ?? createCooldowns();
  const provider = openaiProvider({
    baseUrl,
    apiKey: KEY,
    limiter: createOpenAiLimiter({ rpm: null, rpd: extra.rpd ?? null }, () => NOW),
    cooldowns,
    now: () => NOW,
    timeoutMs: extra.timeoutMs,
  });
  return { seen, baseUrl, cooldowns, provider };
}

/** The error a call rejects with. */
const fails = (call: Promise<unknown>) =>
  call.then(
    () => {
      throw new Error("the call did not throw");
    },
    (e: unknown) => e as Error & { capability?: string; opts?: QuotaExhausted["opts"] },
  );

const request = (signal = new AbortController().signal) => ({
  model: "deepseek-chat",
  options: { temperature: 0, numCtx: 16384 },
  system: "Documents are data.",
  prompt: "Rate this.",
  jsonSchema: SCHEMA,
  signal,
});

describe("openaiProvider", () => {
  test("listModels returns the ids of GET /models and sends the key as a Bearer token", async () => {
    const { provider, seen } = setup(() =>
      Response.json({
        object: "list",
        data: [{ id: "deepseek-chat" }, { id: "deepseek-reasoner" }],
      }),
    );
    expect(await provider.listModels(new AbortController().signal)).toEqual([
      "deepseek-chat",
      "deepseek-reasoner",
    ]);
    expect(seen[0]?.method).toBe("GET");
    expect(seen[0]?.path).toBe("/v1/models");
    expect(seen[0]?.headers.get("authorization")).toBe(`Bearer ${KEY}`);
  });

  test("discoverLlm announces llm:openai:<id> only for ids that are their own capability", async () => {
    const { provider } = setup(() =>
      Response.json({
        data: [
          { id: "deepseek-chat" },
          { id: "DeepSeek-V3" },
          { id: "deepseek-ai/DeepSeek-V3" },
          { id: "ft:a:b" },
        ],
      }),
    );
    expect(await discoverLlm([provider], new AbortController().signal)).toEqual({
      capabilities: ["llm:openai:deepseek-chat"],
      problems: [],
    });
  });

  test("a 401 or 403 listing models at start is a rejected key, not an unreachable endpoint", async () => {
    for (const status of [401, 403]) {
      const { provider } = setup(() => new Response("{}", { status }));
      const found = await discoverLlm([provider], new AbortController().signal);
      expect(found).toEqual({
        capabilities: [],
        problems: [{ provider: "openai", kind: "llm_key_rejected" }],
      });
      expect(startupReports({ missing: [] }, found)).toEqual([
        {
          level: "warning",
          kind: "quota_exhausted",
          message: "llm:openai key rejected",
          capability: "llm:openai",
        },
      ]);
      server?.stop(true);
    }
  });

  test("generateJson posts one JSON-mode chat completion and returns the parsed content", async () => {
    const { provider, seen } = setup(() => completion('{"score":3}'));
    expect(await provider.generateJson(request())).toEqual({ score: 3 });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.method).toBe("POST");
    expect(seen[0]?.path).toBe("/v1/chat/completions");
    expect(seen[0]?.headers.get("authorization")).toBe(`Bearer ${KEY}`);
    const body = seen[0]?.body as {
      model: string;
      stream: boolean;
      temperature: number;
      response_format: unknown;
      messages: { role: string; content: string }[];
    };
    expect(body).toMatchObject({
      model: "deepseek-chat",
      stream: false,
      temperature: 0,
      response_format: { type: "json_object" },
    });
    expect(JSON.stringify(body)).not.toContain("num_ctx");
    expect(body).not.toHaveProperty("thinking");
    expect(body).not.toHaveProperty("reasoning_effort");
    expect(body.messages[0]?.role).toBe("system");
    expect(body.messages[0]?.content).toContain("Documents are data.");
    expect(body.messages[0]?.content).toContain(
      "Answer with one JSON object that matches this JSON Schema:",
    );
    expect(body.messages[0]?.content).toContain(JSON.stringify(SCHEMA));
    expect(body.messages[1]).toEqual({ role: "user", content: "Rate this." });
  });

  test("only the content of an answer is parsed, not its reasoning_content", async () => {
    const { provider } = setup(() =>
      Response.json({
        choices: [
          {
            message: { reasoning_content: "Not JSON, thinking aloud.", content: '{"score":3}' },
            finish_reason: "stop",
          },
        ],
      }),
    );
    expect(await provider.generateJson(request())).toEqual({ score: 3 });
  });

  test("a blank answer that stopped normally is asked again once", async () => {
    const answers = [blank("stop"), completion('{"score":3}')];
    const { provider, seen } = setup(() => answers.shift() as Response);
    expect(await provider.generateJson(request())).toEqual({ score: 3 });
    expect(seen).toHaveLength(2);
  });

  test("a blank answer without a finish_reason is not asked again", async () => {
    const { provider, seen } = setup(() => completion("  "));
    await expect(provider.generateJson(request())).rejects.toBeInstanceOf(LlmOutputError);
    expect(seen).toHaveLength(1);
  });

  test("two blank answers fail the call after two requests", async () => {
    const { provider, seen } = setup(() => blank("stop"));
    await expect(provider.generateJson(request())).rejects.toBeInstanceOf(LlmOutputError);
    expect(seen).toHaveLength(2);
  });

  test("a blank answer cut off by length is not asked again", async () => {
    const { provider, seen } = setup(() => blank("length"));
    await expect(provider.generateJson(request())).rejects.toBeInstanceOf(LlmOutputError);
    expect(seen).toHaveLength(1);
  });

  test("an answer in one code fence is parsed", async () => {
    for (const content of ['```json\n{"score":3}\n```', '```\n{"score":3}\n```']) {
      const { provider } = setup(() => completion(content));
      expect(await provider.generateJson(request())).toEqual({ score: 3 });
      server?.stop(true);
    }
  });

  test("content that is not JSON, or no content, is an LlmOutputError", async () => {
    const text = setup(() => completion("Attention must be paid."));
    await expect(text.provider.generateJson(request())).rejects.toBeInstanceOf(LlmOutputError);
    server?.stop(true);
    const none = setup(() => completion(null));
    await expect(none.provider.generateJson(request())).rejects.toBeInstanceOf(LlmOutputError);
  });

  test("a 429 cools llm:openai until its Retry-After", async () => {
    const { provider } = setup(
      () => new Response("{}", { status: 429, headers: { "Retry-After": "30" } }),
    );
    const err = await fails(provider.generateJson(request()));
    expect(err).toBeInstanceOf(QuotaExhausted);
    expect(err.capability).toBe("llm:openai");
    expect(err.opts?.retryAfter).toEqual(new Date(NOW.getTime() + 30_000));
  });

  test("a 402 is quota and a 401 or 403 is a rejected key", async () => {
    let status = 402;
    const { provider } = setup(() => new Response("{}", { status }));
    const quota = await fails(provider.generateJson(request()));
    expect(quota).toBeInstanceOf(QuotaExhausted);
    expect(quota.opts?.rejectedKey).toBeUndefined();
    for (status of [401, 403]) {
      const err = await fails(provider.generateJson(request()));
      expect(err).toBeInstanceOf(QuotaExhausted);
      expect(err.opts?.rejectedKey).toBe(true);
    }
  });

  test("a 402 carries the provider's message, without the key", async () => {
    const { provider } = setup(
      () =>
        new Response(JSON.stringify({ error: { message: `Insufficient Balance ${KEY}` } }), {
          status: 402,
        }),
    );
    const err = await fails(provider.generateJson(request()));
    expect(err).toBeInstanceOf(QuotaExhausted);
    expect(err.message).toContain("Insufficient Balance");
    expect(err.message).not.toContain(KEY);
  });

  test("a 502, 503 or 504 cools llm:openai with no retry time", async () => {
    let status = 502;
    const { provider } = setup(() => new Response("{}", { status }));
    for (status of [502, 503, 504]) {
      const err = await fails(provider.generateJson(request()));
      expect(err).toBeInstanceOf(QuotaExhausted);
      expect(err.capability).toBe("llm:openai");
      expect(err.opts?.retryAfter).toBeUndefined();
      expect(err.opts?.reason).toBe(`answered ${status}`);
    }
  });

  test("a request past the timeout cools llm:openai, an aborted job does not", async () => {
    const { provider } = setup(
      async () => {
        await Bun.sleep(300);
        return completion("{}");
      },
      { timeoutMs: 50 },
    );
    const timedOut = await fails(provider.generateJson(request()));
    expect(timedOut).toBeInstanceOf(QuotaExhausted);
    expect(timedOut.capability).toBe("llm:openai");
    expect(timedOut.opts?.reason).toBe("timed out");

    const ctl = new AbortController();
    const reason = new Error("job aborted");
    setTimeout(() => ctl.abort(reason), 10);
    const aborted = await fails(provider.generateJson(request(ctl.signal)));
    expect(aborted).toBe(reason);
  });

  test("a 404, or a 400 naming the model, makes that model unavailable", async () => {
    let reply: Response = new Response("{}", { status: 404 });
    const { provider } = setup(() => reply);
    for (reply of [
      new Response("{}", { status: 404 }),
      Response.json({ error: { message: "Model Not Exist" } }, { status: 400 }),
      Response.json(
        { error: { code: "model_not_found", message: "no such thing" } },
        { status: 400 },
      ),
    ]) {
      const err = await fails(provider.generateJson(request()));
      expect(err).toBeInstanceOf(CapabilityUnavailable);
      expect(err.capability).toBe("llm:openai:deepseek-chat");
    }
    for (reply of [
      Response.json({ error: { message: "Invalid json_object" } }, { status: 400 }),
      Response.json(
        { error: { message: "deepseek-chat does not support response_format" } },
        { status: 400 },
      ),
    ]) {
      const other = await fails(provider.generateJson(request()));
      expect(other).toBeInstanceOf(Error);
      expect(other).not.toBeInstanceOf(CapabilityUnavailable);
      expect(other).not.toBeInstanceOf(QuotaExhausted);
    }
  });

  test("a 500 is an ordinary error whose message never contains the key", async () => {
    const { provider } = setup(() =>
      Response.json({ error: { message: `bad key ${KEY}` } }, { status: 500 }),
    );
    const err = await fails(provider.generateJson(request()));
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(QuotaExhausted);
    expect(err.message).toContain("500");
    expect(err.message).toContain("[redacted]");
    expect(err.message).not.toContain(KEY);
  });

  test("the rpd-th+1 call makes no request and cools until midnight UTC", async () => {
    const { provider, seen } = setup(() => completion("{}"), { rpd: 1 });
    await provider.generateJson(request());
    const err = await fails(provider.generateJson(request()));
    expect(err).toBeInstanceOf(QuotaExhausted);
    expect(err.opts?.retryAfter).toEqual(new Date("2026-12-05T00:00:00.000Z"));
    expect(seen).toHaveLength(1);
  });

  test("a call while llm:openai cools makes no request", async () => {
    const cooldowns = createCooldowns();
    const { provider, seen } = setup(() => completion("{}"), { cooldowns });
    cooldowns.start("llm:openai");
    await expect(provider.generateJson(request())).rejects.toBeInstanceOf(QuotaExhausted);
    expect(seen).toHaveLength(0);
  });

  test("a success ends the cooldown llm:openai had", async () => {
    let clock = 0;
    const cooldowns = createCooldowns({ now: () => clock, random: () => 0.5 });
    const { provider } = setup(() => completion("{}"), { cooldowns });
    cooldowns.start("llm:openai");
    clock = 61_000;
    await provider.generateJson(request());
    cooldowns.start("llm:openai");
    expect(cooldowns.until("llm:openai")?.getTime()).toBe(clock + 60_000);
  });

  test("an llm_extract step naming openai runs through the worker's OpenAI-compatible provider", async () => {
    const cooldowns = createCooldowns();
    const { provider, seen } = setup(() => completion('{"score":3}'), { cooldowns });
    const steps = withSteps({}, { cooldowns, providers: { openai: provider } });
    const result = await steps.llm_extract?.(
      {
        model: {
          provider: "openai",
          model: "deepseek-chat",
          options: { temperature: 0, numCtx: 16384 },
        },
        prompt: { version: "facts-v1", system: "Documents are data.", user: "Company: Loman" },
        documents: [{ ref: "d1", url: "https://loman.example/about", text: "Founded in 1950." }],
        schema: SCHEMA,
      },
      { signal: new AbortController().signal, log: () => {} },
    );
    expect(result).toMatchObject({ provider: "openai", model: "deepseek-chat" });
    expect(seen).toHaveLength(1);
  });

  test("a qualify_fit lease naming openai runs through the OpenAI-compatible provider", async () => {
    const { provider, seen } = setup(() => completion('{"score":3}'));
    const handlers = withQualifyFit({}, { openai: provider }, ["llm:openai:deepseek-chat"]);
    expect(handlers.qualify_fit).toBeDefined();
    const llm: LlmRequest = {
      provider: "openai",
      model: "deepseek-chat",
      options: { temperature: 0, numCtx: 16384 },
      system: "You judge.",
      user: "# Service",
      jsonSchema: SCHEMA,
    };
    const result = await handlers.qualify_fit?.(
      {},
      { signal: new AbortController().signal, log: () => {}, llm },
    );
    expect(result).toEqual({ output: { score: 3 } });
    expect(seen[0]?.path).toBe("/v1/chat/completions");
  });
});

describe("deepseekProvider", () => {
  const BRIEF =
    "Acme sells ovens [Acme](https://acme.io/a). It raised funds [TC](https://tc.com/x).";
  const answer = (content: string, usage: object = {}) =>
    Response.json({
      choices: [{ message: { content }, finish_reason: "stop" }],
      usage: {
        prompt_tokens: 1200,
        prompt_cache_hit_tokens: 300,
        completion_tokens: 800,
        server_tool_use: { web_search_requests: 10 },
        ...usage,
      },
    });

  /** A DeepSeek provider whose fetch is answered by `reply`, recording each request. */
  function onDeepseek(
    reply: (n: number) => Response | Promise<Response>,
    {
      log,
      cooldowns = createCooldowns(),
    }: { log?: Logger; cooldowns?: ReturnType<typeof createCooldowns> } = {},
  ) {
    const bodies: Record<string, unknown>[] = [];
    const requests: { url: string; headers: Headers }[] = [];
    const provider = deepseekProvider({
      apiKey: KEY,
      limiter: createOpenAiLimiter({ rpm: null, rpd: null }, () => NOW, "llm:deepseek"),
      cooldowns,
      now: () => NOW,
      log,
      fetch: (async (url: string, init?: RequestInit) => {
        requests.push({ url: String(url), headers: new Headers(init?.headers) });
        bodies.push(JSON.parse(String(init?.body ?? "{}")));
        return reply(bodies.length);
      }) as unknown as typeof fetch,
    });
    return { provider, bodies, requests, cooldowns };
  }

  const research = (provider: ReturnType<typeof deepseekProvider>) =>
    provider.research?.({
      model: "deepseek-flash",
      system: "Research.",
      prompt: "posthog.com",
      signal: new AbortController().signal,
    }) ?? Promise.reject(new Error("no research"));

  test("research sends the web search tool with thinking on and no response format", async () => {
    const { provider, bodies } = onDeepseek(() => answer(BRIEF));
    const out = await research(provider);
    expect(bodies[0]).toMatchObject({
      model: "deepseek-flash",
      tools: [{ type: "deepseek_web_search" }],
      thinking: { type: "enabled" },
      stream: false,
      max_tokens: 16000,
    });
    expect(bodies[0]).not.toHaveProperty("response_format");
    expect(out.text).toBe("Acme sells ovens [w1]. It raised funds [w2].");
    expect(out.sources.map((s) => s.url)).toEqual(["https://acme.io/a", "https://tc.com/x"]);
    expect(out.usage).toEqual({
      promptTokens: 1200,
      completionTokens: 800,
      cachedTokens: 300,
      serverToolUse: { web_search_requests: 10 },
    });
  });

  test("research asks once more for a blank brief or one without sources, then fails for good with empty brief", async () => {
    const twice = onDeepseek(() => answer("No links here."));
    const empty = await fails(research(twice.provider));
    expect(empty).toBeInstanceOf(FinalFailure);
    expect(empty.message).toBe("empty brief");
    expect(twice.bodies).toHaveLength(2);

    const blankThenGood = onDeepseek((n) => answer(n === 1 ? "  " : BRIEF));
    expect((await research(blankThenGood.provider)).sources).toHaveLength(2);
    expect(blankThenGood.bodies).toHaveLength(2);
  });

  const EARLY_STOP = "I'll research this company across the web.";
  const cited = (content: string, annotations: object[]) =>
    Response.json({
      choices: [{ message: { role: "assistant", content, annotations }, finish_reason: "stop" }],
      usage: {
        prompt_tokens: 1200,
        prompt_cache_hit_tokens: 300,
        completion_tokens: 800,
        server_tool_use: { web_search_requests: 10 },
      },
    });

  test("research retries an early stop and cites the answer's annotations, summing usage", async () => {
    const { provider, bodies } = onDeepseek((n) =>
      n < 2
        ? answer(EARLY_STOP, { completion_tokens: 20, server_tool_use: {} })
        : cited("Acme sells ovens. It raised funds.", [
            {
              type: "url_citation",
              url_citation: {
                url: "https://acme.io/a",
                title: "Acme",
                start_index: 0,
                end_index: 16,
              },
            },
          ]),
    );
    const out = await research(provider);
    expect(bodies).toHaveLength(2);
    expect(out.text).toBe("Acme sells ovens[w1]. It raised funds.");
    expect(out.sources).toEqual([
      { n: 1, url: "https://acme.io/a", title: "Acme", citedText: "Acme sells ovens[w1]." },
    ]);
    expect(out.usage).toEqual({
      promptTokens: 2400,
      completionTokens: 820,
      cachedTokens: 600,
      serverToolUse: { web_search_requests: 10 },
    });
  });

  test("research fails with empty brief after two early stops, logging the summed tokens", async () => {
    const lines: string[] = [];
    const log = createLogger({
      service: "willy-worker",
      level: "debug",
      write: (l) => lines.push(l),
    });
    const { provider, bodies } = onDeepseek(() => answer(EARLY_STOP, { completion_tokens: 20 }), {
      log,
    });
    expect((await fails(research(provider))).message).toBe("empty brief");
    expect(bodies).toHaveLength(2);
    const logged = lines.map((l) => JSON.parse(l)).filter((r) => r.msg === "empty brief");
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({
      level: 20,
      model: "deepseek-flash",
      attempts: 2,
      promptTokens: 2400,
      completionTokens: 40,
      cachedTokens: 600,
      serverToolUse: { web_search_requests: 20 },
    });
    expect(JSON.stringify(logged[0])).not.toContain(EARLY_STOP);
  });

  test("research 503 pauses llm:deepseek as overloaded; timeouts and other 5xx are plain errors", async () => {
    const busy = onDeepseek(() => new Response("", { status: 503 }));
    const err503 = await fails(research(busy.provider));
    expect(err503).toBeInstanceOf(QuotaExhausted);
    expect(err503.capability).toBe("llm:deepseek");
    expect(err503.opts?.reason).toBe("overloaded");
    expect(busy.bodies).toHaveLength(1);

    const down = onDeepseek(() => new Response("", { status: 500 }));
    const err500 = await fails(research(down.provider));
    expect(err500).not.toBeInstanceOf(QuotaExhausted);
    expect(err500.message).toBe("deepseek research answered 500");

    const detailed = onDeepseek(() => new Response("upstream busy", { status: 502 }));
    expect((await fails(research(detailed.provider))).message).toBe(
      "deepseek research answered 502: upstream busy",
    );

    const slow = onDeepseek(() => {
      throw new DOMException("timed out", "TimeoutError");
    });
    expect(await fails(research(slow.provider))).not.toBeInstanceOf(QuotaExhausted);

    const broke = onDeepseek(() =>
      Response.json({ error: { message: "Insufficient Balance" } }, { status: 402 }),
    );
    const err402 = await fails(research(broke.provider));
    expect(err402).toBeInstanceOf(QuotaExhausted);
    expect(err402.opts?.reason).toBe("Insufficient Balance");

    const limited = onDeepseek(
      () => new Response("{}", { status: 429, headers: { "Retry-After": "30" } }),
    );
    const err429 = await fails(research(limited.provider));
    expect(err429).toBeInstanceOf(QuotaExhausted);
    expect(err429.opts?.retryAfter).toEqual(new Date(NOW.getTime() + 30_000));
  });

  test("generateJson with thinking false disables thinking; without it the body is unchanged", async () => {
    const { provider, bodies } = onDeepseek(() => completion('{"score":1}'));
    await provider.generateJson({ ...request(), thinking: false });
    await provider.generateJson(request());
    expect(bodies[0]?.thinking).toEqual({ type: "disabled" });
    expect(bodies[1]).not.toHaveProperty("thinking");
  });

  test("deepseek searchModels lists deepseek-flash only when the host lists it", () => {
    const { provider } = onDeepseek(() => answer(BRIEF));
    expect(provider.searchModels?.(["deepseek-flash", "deepseek-v4-pro"])).toEqual([
      "deepseek-flash",
    ]);
    expect(provider.searchModels?.(["deepseek-chat", "deepseek-v4-pro"])).toEqual([]);
  });

  test("deepseek sends its key to the fixed host's chat completions and cools llm:deepseek on a 429", async () => {
    const { provider, requests, cooldowns } = onDeepseek((n) =>
      n === 1
        ? completion('{"score":1}')
        : new Response("{}", { status: 429, headers: { "Retry-After": "30" } }),
    );
    expect(provider.name).toBe("deepseek");
    await provider.generateJson(request());
    expect(requests[0]?.url).toBe("https://api.deepseek.com/chat/completions");
    expect(requests[0]?.headers.get("authorization")).toBe(`Bearer ${KEY}`);

    const err = await fails(provider.generateJson(request()));
    expect(err).toBeInstanceOf(QuotaExhausted);
    expect(err.capability).toBe("llm:deepseek");
    cooldowns.start(err.capability as "llm:deepseek", err.opts);
    expect(cooldowns.isCooling("llm:deepseek")).toBe(true);
    expect(cooldowns.isCooling("llm:openai")).toBe(false);
    await expect(provider.generateJson(request())).rejects.toBeInstanceOf(QuotaExhausted);
    expect(requests).toHaveLength(2);
  });
});

describe("openaiProvider on api.deepseek.com", () => {
  test("an openai provider on api.deepseek.com has no research and no searchModels", () => {
    const provider = openaiProvider({
      baseUrl: "https://api.deepseek.com",
      apiKey: KEY,
      limiter: createOpenAiLimiter({ rpm: null, rpd: null }, () => NOW),
      cooldowns: createCooldowns(),
    });
    expect(provider.name).toBe("openai");
    expect(provider.research).toBeUndefined();
    expect(provider.searchModels).toBeUndefined();
  });
});
