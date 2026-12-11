import { afterEach, describe, expect, test } from "bun:test";
import { discoverLlm } from "../src/connectors/discover";
import { deepseekConnector, openaiConnector } from "../src/connectors/openai";
import { LlmOutputError } from "../src/connectors/provider";
import { createCooldowns } from "../src/cooldowns";
import { silentLogger } from "../src/log";
import { CapabilityUnavailable, QuotaExhausted } from "../src/quota";
import { startupReports } from "../src/report";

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
  const provider = openaiConnector({
    baseUrl,
    apiKey: KEY,
    limits: { rpm: null, rpd: extra.rpd ?? null },
    now: () => NOW,
    timeoutMs: extra.timeoutMs,
  })({ cooldowns, log: silentLogger });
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
  system: "Documents are data.",
  prompt: "Rate this.",
  jsonSchema: SCHEMA,
  signal,
});

describe("openai connector", () => {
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
    expect(await discoverLlm([provider], new AbortController().signal)).toMatchObject({
      capabilities: ["llm:openai:deepseek-chat"],
      problems: [],
    });
  });

  test("a 401 or 403 listing models at start is a rejected key, not an unreachable endpoint", async () => {
    for (const status of [401, 403]) {
      const { provider } = setup(() => new Response("{}", { status }));
      const found = await discoverLlm([provider], new AbortController().signal);
      expect(found).toMatchObject({
        capabilities: [],
        problems: [{ provider: "openai", kind: "llm_key_rejected" }],
      });
      expect(startupReports(found.problems)).toEqual([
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
});

describe("deepseek connector", () => {
  /** A DeepSeek connector whose fetch is answered by `reply`, recording each request. */
  function onDeepseek(reply: (n: number) => Response | Promise<Response>) {
    const cooldowns = createCooldowns();
    const bodies: Record<string, unknown>[] = [];
    const requests: { url: string; headers: Headers }[] = [];
    const provider = deepseekConnector({
      apiKey: KEY,
      limits: { rpm: null, rpd: null },
      now: () => NOW,
      fetch: (async (url: string, init?: RequestInit) => {
        requests.push({ url: String(url), headers: new Headers(init?.headers) });
        bodies.push(JSON.parse(String(init?.body ?? "{}")));
        return reply(bodies.length);
      }) as unknown as typeof fetch,
    })({ cooldowns, log: silentLogger });
    return { provider, bodies, requests, cooldowns };
  }

  describe("search", () => {
    const searched = () =>
      Response.json({
        choices: [
          {
            message: {
              content: "Loman sells widgets.",
              annotations: [
                {
                  type: "url_citation",
                  url_citation: {
                    url: "https://news.example/loman",
                    title: "Loman news",
                    start_index: 0,
                    end_index: 5,
                  },
                },
              ],
              server_tool_calls: [
                {
                  calls: [
                    {
                      type: "search",
                      sources: [
                        {
                          url: "https://news.example/loman",
                          title: "Loman news",
                          snippet: "Loman sells widgets in Boston.",
                        },
                        { url: "https://other.example/x", title: "Other" },
                      ],
                    },
                  ],
                },
              ],
            },
          },
        ],
      });
    test("only deepseek-flash is a search model", () => {
      const { provider } = onDeepseek(() => completion("{}"));
      expect(provider.searchModels?.(["deepseek-flash", "deepseek-v4-pro"])).toEqual([
        "deepseek-flash",
      ]);
      const plain = setup(() => completion("{}")).provider;
      expect(plain.searchModels).toBeUndefined();
      expect(plain.search).toBeUndefined();
    });

    test("a search sends deepseek_web_search and returns the text with the cited and searched pages", async () => {
      const { provider, bodies } = onDeepseek(searched);
      const out = await provider.search?.({
        model: "deepseek-flash",
        system: "sys",
        prompt: "Research Loman.",
        signal: new AbortController().signal,
      });
      expect(bodies[0]).toMatchObject({
        model: "deepseek-flash",
        tools: [{ type: "deepseek_web_search" }],
        messages: [
          { role: "system", content: "sys" },
          { role: "user", content: "Research Loman." },
        ],
      });
      expect(out).toEqual({
        text: "Loman sells widgets.",
        sources: [
          {
            url: "https://news.example/loman",
            title: "Loman news",
            quote: "Loman sells widgets in Boston.",
          },
          { url: "https://other.example/x", title: "Other" },
        ],
      });
    });

    test("a search answer cut at the token limit throws LlmOutputError", async () => {
      const { provider } = onDeepseek(() =>
        Response.json({ choices: [{ finish_reason: "length", message: { content: "" } }] }),
      );
      const err = await fails(
        provider.search?.({
          model: "deepseek-flash",
          system: "s",
          prompt: "p",
          signal: new AbortController().signal,
        }) ?? Promise.reject(new Error("no search")),
      );
      expect(err).toBeInstanceOf(LlmOutputError);
    });

    test("a 429 on a search cools llm:deepseek", async () => {
      const { provider } = onDeepseek(() => new Response("{}", { status: 429 }));
      const err = await fails(
        provider.search?.({
          model: "deepseek-flash",
          system: "s",
          prompt: "p",
          signal: new AbortController().signal,
        }) ?? Promise.reject(new Error("no search")),
      );
      expect(err).toBeInstanceOf(QuotaExhausted);
      expect(err.capability).toBe("llm:deepseek");
    });
  });

  test("generateJson with thinking false disables thinking; without it the body is unchanged", async () => {
    const { provider, bodies } = onDeepseek(() => completion('{"score":1}'));
    await provider.generateJson({ ...request(), thinking: false });
    await provider.generateJson(request());
    expect(bodies[0]?.thinking).toEqual({ type: "disabled" });
    expect(bodies[1]).not.toHaveProperty("thinking");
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
