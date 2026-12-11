import { afterEach, describe, expect, spyOn, test } from "bun:test";
import Anthropic from "@anthropic-ai/sdk";
import { createLogger } from "@willy/shared/log";
import { anthropicConnector, modelFamily } from "../src/connectors/anthropic";
import { discoverLlm } from "../src/connectors/discover";
import { LlmOutputError } from "../src/connectors/provider";
import { createCooldowns } from "../src/cooldowns";
import { silentLogger } from "../src/log";
import { CapabilityUnavailable, QuotaExhausted } from "../src/quota";

const KEY = "sk-ant-test-secret";
const NOW = new Date("2026-12-04T12:00:00.000Z");
const SCHEMA = {
  type: "object",
  properties: { reason: { type: "string", maxLength: 300 }, score: { type: "integer" } },
  required: ["reason", "score"],
};

interface Seen {
  method: string;
  path: string;
  headers: Headers;
  body: Record<string, unknown> | null;
}

/** The fields of a sent message request the tests read. */
interface Body {
  model: string;
  max_tokens: number;
  system: unknown;
  messages: { role: string; content: unknown }[];
  output_config: { format: { type: string; schema: Record<string, unknown> }; effort?: string };
  thinking?: unknown;
}

const bodyOf = (s: Seen | undefined) => s?.body as unknown as Body;

let server: ReturnType<typeof Bun.serve> | undefined;
afterEach(() => {
  server?.stop(true);
  server = undefined;
});

interface FakeModel {
  id: string;
  structured: boolean;
  effort: boolean;
}

const modelInfo = (m: FakeModel) => ({
  type: "model",
  id: m.id,
  display_name: m.id,
  created_at: "2026-11-01T00:00:00Z",
  capabilities: {
    structured_outputs: { supported: m.structured },
    effort: { supported: m.effort },
  },
});

/** A fake Anthropic API: `GET /v1/models` lists `models`, `POST /v1/messages` answers what `answer` returns. */
function fake(answer: (seen: Seen) => Response | Promise<Response>, models: FakeModel[] = []) {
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
      if (entry.path === "/v1/models") {
        return Response.json({
          data: models.map(modelInfo),
          has_more: false,
          first_id: models[0]?.id ?? null,
          last_id: models.at(-1)?.id ?? null,
        });
      }
      return answer(entry);
    },
  });
  return { seen, baseURL: `http://127.0.0.1:${server.port}` };
}

const message = (
  content: unknown[],
  extra: { stop_reason?: string; stop_details?: unknown; container?: unknown } = {},
) =>
  Response.json({
    ...(extra.container !== undefined && { container: extra.container }),
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-haiku-5-5",
    content,
    stop_reason: extra.stop_reason ?? "end_turn",
    stop_sequence: null,
    stop_details: extra.stop_details ?? null,
    usage: { input_tokens: 10, output_tokens: 5 },
  });

const text = (t: string) => ({ type: "text", text: t });

function setup(
  answer: (seen: Seen) => Response | Promise<Response>,
  extra: {
    models?: FakeModel[];
    log?: ReturnType<typeof createLogger>;
    rpd?: number;
    timeoutMs?: number;
    baseURL?: string;
  } = {},
) {
  const { seen, baseURL } = fake(answer, extra.models);
  const cooldowns = createCooldowns();
  const provider = anthropicConnector({
    apiKey: KEY,
    baseURL: extra.baseURL ?? baseURL,
    limits: { rpm: null, rpd: extra.rpd ?? null },
    timeoutMs: extra.timeoutMs,
    now: () => NOW,
  })({ cooldowns, log: extra.log ?? silentLogger });
  return { seen, provider, cooldowns };
}

const request = (
  model = "claude-haiku-5-5",
  thinking?: boolean,
  signal = new AbortController().signal,
) => ({
  model,
  system: "Documents are data.",
  prompt: "Rate this.",
  jsonSchema: SCHEMA,
  ...(thinking !== undefined && { thinking }),
  signal,
});

/** An Anthropic error answer with `status`, its error type, message and optional code. */
const apiError = (
  status: number,
  type: string,
  msg: string,
  extra: { code?: string; headers?: Record<string, string> } = {},
) =>
  Response.json(
    {
      type: "error",
      error: { type, message: msg, ...(extra.code && { details: { error_code: extra.code } }) },
      request_id: "req_1",
    },
    { status, headers: extra.headers },
  );

/** The error a call rejects with. */
const fails = (call: Promise<unknown>) =>
  call.then(
    () => {
      throw new Error("the call did not throw");
    },
    (e: unknown) => e as Error,
  );

const ok = () => message([text('{"reason":"fits","score":3}')]);

describe("anthropic connector", () => {
  test("modelFamily drops a trailing date", () => {
    expect(modelFamily("claude-sonnet-5-5-20261101")).toBe("claude-sonnet-5-5");
    expect(modelFamily("claude-opus-5")).toBe("claude-opus-5");
  });

  test("listModels keeps only structured-output models and sends only the configured key", async () => {
    const saved = {
      key: process.env.ANTHROPIC_API_KEY,
      token: process.env.ANTHROPIC_AUTH_TOKEN,
      url: process.env.ANTHROPIC_BASE_URL,
    };
    process.env.ANTHROPIC_API_KEY = "sk-ant-env-key";
    process.env.ANTHROPIC_AUTH_TOKEN = "env-token";
    process.env.ANTHROPIC_BASE_URL = "http://127.0.0.1:1";
    try {
      const { provider, seen } = setup(ok, {
        models: [
          { id: "claude-haiku-5-5", structured: true, effort: true },
          { id: "claude-old", structured: false, effort: false },
          { id: "claude-opus-5-5", structured: true, effort: true },
        ],
      });
      expect(await provider.listModels(new AbortController().signal)).toEqual([
        "claude-haiku-5-5",
        "claude-opus-5-5",
      ]);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.method).toBe("GET");
      expect(seen[0]?.headers.get("authorization")).toBe(`Bearer ${KEY}`);
      expect(seen[0]?.headers.get("x-api-key")).toBeNull();
    } finally {
      for (const [name, value] of [
        ["ANTHROPIC_API_KEY", saved.key],
        ["ANTHROPIC_AUTH_TOKEN", saved.token],
        ["ANTHROPIC_BASE_URL", saved.url],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  test("generateJson sends the cleaned format, the original schema in the user turn, cache_control on system and no temperature", async () => {
    const { provider, seen } = setup(ok);
    expect(await provider.generateJson(request())).toEqual({ reason: "fits", score: 3 });
    const body = bodyOf(seen[0]);
    expect(seen[0]?.path).toBe("/v1/messages");
    expect(body.model).toBe("claude-haiku-5-5");
    expect(body.max_tokens).toBe(16000);
    expect(body.output_config.format.type).toBe("json_schema");
    expect(JSON.stringify(body.output_config.format.schema)).not.toContain("maxLength");
    expect(body.output_config.format.schema.additionalProperties).toBe(false);
    expect(body.system).toEqual([
      { type: "text", text: "Documents are data.", cache_control: { type: "ephemeral" } },
    ]);
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0]?.role).toBe("user");
    const user = JSON.stringify(body.messages[0]?.content);
    expect(user).toContain("Rate this.");
    expect(user).toContain("Answer with one JSON object that matches this JSON Schema:");
    expect(user).toContain(JSON.stringify('"maxLength":300').slice(1, -1));
    for (const absent of ["temperature", "top_p", "tool_choice", "cache_control"]) {
      expect(body).not.toHaveProperty(absent);
    }
  });

  test("thinking false follows the model table", async () => {
    const cases: [string, unknown, string | undefined][] = [
      ["claude-opus-5-5", undefined, "low"],
      ["claude-fable-5-2", undefined, "low"],
      ["claude-mythos-5", undefined, "low"],
      ["claude-sonnet-5-5", { type: "between_tools" }, "low"],
      ["claude-sonnet-5-5-20261101", { type: "between_tools" }, "low"],
      ["claude-haiku-5-5", { type: "disabled" }, "low"],
      ["claude-opus-5", { type: "disabled" }, "low"],
    ];
    for (const [model, thinking, effort] of cases) {
      const { provider, seen } = setup(ok);
      await provider.generateJson(request(model, false));
      const body = bodyOf(seen[0]);
      expect([model, body.thinking]).toEqual([model, thinking]);
      expect([model, body.output_config.effort]).toEqual([model, effort]);
      server?.stop(true);
    }
  });

  test("an unlisted model with effort support gets effort low; without it nothing", async () => {
    const { provider, seen } = setup(ok, {
      models: [
        { id: "claude-sonnet-5", structured: true, effort: true },
        { id: "claude-haiku-4-5", structured: true, effort: false },
      ],
    });
    await provider.listModels(new AbortController().signal);
    await provider.generateJson(request("claude-sonnet-5", false));
    await provider.generateJson(request("claude-haiku-4-5", false));
    const [withEffort, without] = seen.slice(1).map(bodyOf);
    expect(withEffort?.output_config.effort).toBe("low");
    expect(withEffort).not.toHaveProperty("thinking");
    expect(without?.output_config).not.toHaveProperty("effort");
    expect(without).not.toHaveProperty("thinking");
  });

  test("without thinking neither thinking nor effort is sent", async () => {
    const { provider, seen } = setup(ok);
    await provider.generateJson(request("claude-sonnet-5-5"));
    const body = bodyOf(seen[0]);
    expect(body).not.toHaveProperty("thinking");
    expect(body.output_config).not.toHaveProperty("effort");
  });

  test("thinking blocks are skipped and text blocks are joined and parsed", async () => {
    const { provider } = setup(() =>
      message([
        { type: "thinking", thinking: "{not json", signature: "sig" },
        text('{"reason":"fi'),
        text('ts","score":2}'),
      ]),
    );
    expect(await provider.generateJson(request())).toEqual({ reason: "fits", score: 2 });
  });

  test("refusal, max_tokens and no text are LlmOutputErrors with their messages", async () => {
    const lines: string[] = [];
    const log = createLogger({
      service: "willy-worker",
      level: "debug",
      write: (l) => lines.push(l),
    });
    const answers = [
      {
        res: () =>
          message([text("I can't")], {
            stop_reason: "refusal",
            stop_details: { type: "refusal", category: "cyber", explanation: "no" },
          }),
        error: "model refused",
      },
      {
        res: () => message([text('{"reason":')], { stop_reason: "max_tokens" }),
        error: "answer cut at max_tokens",
      },
      { res: () => message([]), error: "model answered with no text" },
    ];
    for (const { res, error } of answers) {
      const { provider } = setup(res, { log });
      const err = await fails(provider.generateJson(request()));
      expect(err).toBeInstanceOf(LlmOutputError);
      expect(err.message).toBe(error);
      server?.stop(true);
    }
    const refused = lines.map((l) => JSON.parse(l)).find((l) => l.msg === "model refused");
    expect(refused).toMatchObject({ level: 20, model: "claude-haiku-5-5", category: "cyber" });
  });

  test("non-JSON text is an LlmOutputError", async () => {
    const { provider } = setup(() => message([text("not json")]));
    expect(await fails(provider.generateJson(request()))).toBeInstanceOf(LlmOutputError);
  });

  test("a failing call makes exactly one request", async () => {
    const { provider, seen } = setup(() =>
      Response.json(
        { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
        { status: 529 },
      ),
    );
    await fails(provider.generateJson(request()));
    expect(seen.length).toBe(1);
  });

  test("a success ends the llm:anthropic cooldown", async () => {
    const { provider, cooldowns } = setup(ok);
    let succeeded = 0;
    const original = cooldowns.succeeded;
    cooldowns.succeeded = (capability) => {
      if (capability === "llm:anthropic") succeeded++;
      original(capability);
    };
    await provider.generateJson(request());
    expect(succeeded).toBe(1);
  });

  test("a call while llm:anthropic cools makes no request", async () => {
    const { provider, seen, cooldowns } = setup(ok);
    cooldowns.start("llm:anthropic");
    const err = await fails(provider.generateJson(request()));
    expect(err).toBeInstanceOf(QuotaExhausted);
    expect(seen).toHaveLength(0);
  });

  test("ANTHROPIC_LOG=debug writes nothing to the console", async () => {
    const saved = process.env.ANTHROPIC_LOG;
    process.env.ANTHROPIC_LOG = "debug";
    const spies = (["debug", "info", "log", "warn", "error"] as const).map((level) =>
      spyOn(console, level).mockImplementation(() => {}),
    );
    try {
      const { provider } = setup(ok);
      await provider.generateJson(request());
      expect(spies.map((spy) => spy.mock.calls.length)).toEqual([0, 0, 0, 0, 0]);
    } finally {
      for (const spy of spies) spy.mockRestore();
      if (saved === undefined) delete process.env.ANTHROPIC_LOG;
      else process.env.ANTHROPIC_LOG = saved;
    }
  });
});

describe("anthropic errors and limits", () => {
  test("a 401 is a rejected key, also when listing models at start", async () => {
    const { provider } = setup(() => apiError(401, "authentication_error", "invalid x-api-key"));
    const err = await fails(provider.generateJson(request()));
    expect(err).toBeInstanceOf(QuotaExhausted);
    expect((err as QuotaExhausted).capability).toBe("llm:anthropic");
    expect((err as QuotaExhausted).opts.rejectedKey).toBe(true);
    server?.stop(true);

    server = Bun.serve({
      port: 0,
      fetch: () => apiError(401, "authentication_error", "invalid x-api-key"),
    });
    const rejected = anthropicConnector({
      apiKey: KEY,
      baseURL: `http://127.0.0.1:${server.port}`,
      limits: { rpm: null, rpd: null },
    })({ cooldowns: createCooldowns(), log: silentLogger });
    expect(await discoverLlm([rejected], new AbortController().signal)).toMatchObject({
      capabilities: [],
      problems: [{ provider: "anthropic", kind: "llm_key_rejected" }],
    });
  });

  test("a 500 listing models is an unreachable provider whose error has neither the key nor the API's text", async () => {
    server = Bun.serve({
      port: 0,
      fetch: () => apiError(500, "api_error", `internal trouble near ${KEY}`),
    });
    const provider = anthropicConnector({
      apiKey: KEY,
      baseURL: `http://127.0.0.1:${server.port}`,
      limits: { rpm: null, rpd: null },
    })({ cooldowns: createCooldowns(), log: silentLogger });
    const err = await fails(provider.listModels(new AbortController().signal));
    expect(err).not.toBeInstanceOf(QuotaExhausted);
    expect(err.message).toBe("anthropic answered 500 listing models");
    expect(await discoverLlm([provider], new AbortController().signal)).toMatchObject({
      capabilities: [],
      problems: [{ provider: "anthropic", kind: "llm_unreachable" }],
    });
  });

  test("a 403 or 404 makes only that model unavailable", async () => {
    let reply = () => apiError(403, "permission_error", "not allowed");
    const { provider, cooldowns } = setup(() => reply());
    for (const [status, reason] of [
      [403, "permission denied"],
      [404, "model not found"],
    ] as const) {
      reply = () =>
        apiError(status, status === 403 ? "permission_error" : "not_found_error", "model: x");
      const err = await fails(provider.generateJson(request("claude-x")));
      expect(err).toBeInstanceOf(CapabilityUnavailable);
      expect((err as CapabilityUnavailable).capability).toBe("llm:anthropic:claude-x");
      expect((err as CapabilityUnavailable).reason).toBe(reason);
    }
    expect(cooldowns.isCooling("llm:anthropic")).toBe(false);
  });

  test("a 429 with enforced_spend_limit_reached pauses with the monthly spend cap reason", async () => {
    const { provider } = setup(() =>
      apiError(429, "rate_limit_error", "spend cap", {
        code: "enforced_spend_limit_reached",
        headers: { "retry-after": "30" },
      }),
    );
    const err = (await fails(provider.generateJson(request()))) as QuotaExhausted;
    expect(err).toBeInstanceOf(QuotaExhausted);
    expect(err.capability).toBe("llm:anthropic");
    expect(err.opts.reason).toBe("monthly spend cap");
    expect(err.opts.retryAfter).toBeUndefined();
  });

  test("a 429 cools until retry-after, else until the exhausted limit's reset", async () => {
    let headers: Record<string, string> = { "retry-after": "30" };
    const { provider } = setup(() => apiError(429, "rate_limit_error", "slow down", { headers }));
    const byHeader = (await fails(provider.generateJson(request()))) as QuotaExhausted;
    expect(byHeader).toBeInstanceOf(QuotaExhausted);
    expect(byHeader.capability).toBe("llm:anthropic");
    expect(byHeader.opts.retryAfter).toEqual(new Date(NOW.getTime() + 30_000));

    headers = {
      "anthropic-ratelimit-requests-remaining": "10",
      "anthropic-ratelimit-requests-reset": "2026-12-04T12:05:00Z",
      "anthropic-ratelimit-tokens-remaining": "100",
      "anthropic-ratelimit-tokens-reset": "2026-12-04T12:04:00Z",
      "anthropic-ratelimit-input-tokens-remaining": "0",
      "anthropic-ratelimit-input-tokens-reset": "2026-12-04T12:01:30Z",
      "anthropic-ratelimit-output-tokens-remaining": "5",
      "anthropic-ratelimit-output-tokens-reset": "2026-12-04T12:03:00Z",
    };
    const byReset = (await fails(provider.generateJson(request()))) as QuotaExhausted;
    expect(byReset).toBeInstanceOf(QuotaExhausted);
    expect(byReset.opts.retryAfter).toEqual(new Date("2026-12-04T12:01:30Z"));

    headers = {};
    const bare = (await fails(provider.generateJson(request()))) as QuotaExhausted;
    expect(bare).toBeInstanceOf(QuotaExhausted);
    expect(bare.opts.retryAfter).toBeUndefined();
  });

  test("a 402 carries the message without the key", async () => {
    const { provider } = setup(() =>
      apiError(402, "billing_error", `Your credit balance is too low for ${KEY}`),
    );
    const err = (await fails(provider.generateJson(request()))) as QuotaExhausted;
    expect(err).toBeInstanceOf(QuotaExhausted);
    expect(err.capability).toBe("llm:anthropic");
    expect(err.opts.rejectedKey).toBeUndefined();
    expect(err.opts.reason).toContain("credit balance is too low");
    expect(err.message).not.toContain(KEY);
  });

  test("a 400 naming the credit balance pauses llm:anthropic like a 402, without Anthropic's message", async () => {
    let text = `Your credit balance is too low to access the Anthropic API ${KEY}`;
    const { provider } = setup(() => apiError(400, "invalid_request_error", text));
    for (text of [text, "YOUR CREDIT BALANCE IS TOO LOW"]) {
      const err = (await fails(provider.generateJson(request()))) as QuotaExhausted;
      expect(err).toBeInstanceOf(QuotaExhausted);
      expect(err.capability).toBe("llm:anthropic");
      expect(err.opts.rejectedKey).toBeUndefined();
      expect(err.opts.reason).toBe("credit balance too low");
      expect(err.message).not.toContain("Anthropic API");
      expect(err.message).not.toContain(KEY);
    }
  });

  test("a 529, 500, 502, 503, 504, a dropped connection or a timeout cools llm:anthropic; an aborted job does not", async () => {
    let status = 529;
    const types: Record<number, string> = {
      529: "overloaded_error",
      500: "api_error",
      504: "timeout_error",
    };
    const { provider } = setup(() => apiError(status, types[status] ?? "api_error", "busy"));
    for (status of [529, 500, 502, 503, 504]) {
      const err = (await fails(provider.generateJson(request()))) as QuotaExhausted;
      expect([status, err instanceof QuotaExhausted]).toEqual([status, true]);
      expect(err.capability).toBe("llm:anthropic");
      expect(err.opts.reason).toBe(status === 529 ? "overloaded" : `answered ${status}`);
    }
    server?.stop(true);

    const gone = Bun.serve({ port: 0, fetch: () => new Response("") });
    const goneURL = `http://127.0.0.1:${gone.port}`;
    gone.stop(true);
    const dropped = setup(ok, { baseURL: goneURL });
    const drop = (await fails(dropped.provider.generateJson(request()))) as QuotaExhausted;
    expect(drop).toBeInstanceOf(QuotaExhausted);
    expect(drop.capability).toBe("llm:anthropic");
    expect(drop.opts.reason).toBe("unreachable");
    server?.stop(true);

    const slow = setup(
      async () => {
        await Bun.sleep(300);
        return ok();
      },
      { timeoutMs: 50 },
    );
    const timedOut = (await fails(slow.provider.generateJson(request()))) as QuotaExhausted;
    expect(timedOut).toBeInstanceOf(QuotaExhausted);
    expect(timedOut.opts.reason).toBe("timed out");

    const ctl = new AbortController();
    setTimeout(() => ctl.abort(new Error("job aborted")), 10);
    const aborted = await fails(
      slow.provider.generateJson(request("claude-haiku-5-5", undefined, ctl.signal)),
    );
    expect(aborted).toBeInstanceOf(Anthropic.APIUserAbortError);
    expect(slow.cooldowns.isCooling("llm:anthropic")).toBe(false);
  });

  test("a 400 or 413 is an ordinary error whose message has no key and at most 200 characters of the API's text", async () => {
    let status = 400;
    const long = `bad request ${KEY} ${"x".repeat(400)}`;
    const { provider } = setup(() =>
      apiError(status, status === 400 ? "invalid_request_error" : "request_too_large", long),
    );
    for (status of [400, 413]) {
      const err = await fails(provider.generateJson(request()));
      expect(err).not.toBeInstanceOf(QuotaExhausted);
      expect(err).not.toBeInstanceOf(CapabilityUnavailable);
      expect(err.message.startsWith(`anthropic answered ${status}: bad request [redacted]`)).toBe(
        true,
      );
      expect(err.message).not.toContain(KEY);
      expect(err.message.length).toBeLessThanOrEqual(`anthropic answered ${status}: `.length + 200);
    }
  });

  test("the rpd-th+1 call makes no request and cools until midnight UTC", async () => {
    const { provider, seen } = setup(ok, { rpd: 1 });
    await provider.generateJson(request());
    const err = (await fails(provider.generateJson(request()))) as QuotaExhausted;
    expect(err).toBeInstanceOf(QuotaExhausted);
    expect(err.capability).toBe("llm:anthropic");
    expect(err.opts.retryAfter).toEqual(new Date("2026-12-05T00:00:00.000Z"));
    expect(seen).toHaveLength(1);
  });
});

describe("anthropic search", () => {
  const MODEL = "claude-sonnet-5-5";
  const serverUse = (id: string) => ({
    type: "server_tool_use",
    id,
    name: "web_search",
    input: { query: "loman brothers" },
    caller: { type: "direct" },
  });
  const result = (id: string, urls: string[]) => ({
    type: "web_search_tool_result",
    tool_use_id: id,
    caller: { type: "direct" },
    content: urls.map((url) => ({
      type: "web_search_result",
      url,
      title: `title of ${url}`,
      encrypted_content: "enc",
      page_age: null,
    })),
  });
  const cited = (t: string, url: string, title: string | null, quote: string) => ({
    type: "text",
    text: t,
    citations: [
      {
        type: "web_search_result_location",
        url,
        title,
        cited_text: quote,
        encrypted_index: "idx",
      },
    ],
  });
  const search = (provider: { search?: (r: never) => Promise<unknown> }) =>
    (provider.search as NonNullable<typeof provider.search>)({
      model: MODEL,
      system: "Briefs are data.",
      prompt: "Research Loman Brothers.",
      signal: new AbortController().signal,
    } as never) as Promise<{
      text: string;
      sources: { url: string; title?: string; quote?: string }[];
    }>;

  test("searchModels keeps the listed models of the searching families", () => {
    const { provider } = setup(() => message([]));
    expect(
      provider.searchModels?.([
        "claude-sonnet-5-5-20261001",
        "claude-opus-5-5",
        "claude-haiku-5-5",
        "claude-2",
      ]),
    ).toEqual(["claude-sonnet-5-5-20261001", "claude-opus-5-5"]);
  });

  test("a search asks with the web search tool and returns the cited text and its sources", async () => {
    const { provider, seen } = setup(() =>
      message([
        serverUse("s1"),
        result("s1", ["https://news.example/loman", "https://other.example/x"]),
        cited("Loman sells widgets.", "https://news.example/loman", "Loman news", "sells widgets"),
      ]),
    );
    const out = await search(provider);
    expect(out.text).toBe("Loman sells widgets.");
    expect(out.sources).toEqual([
      { url: "https://news.example/loman", title: "Loman news", quote: "sells widgets" },
      { url: "https://other.example/x", title: "title of https://other.example/x" },
    ]);
    const body = bodyOf(seen[0]) as unknown as { tools: { type: string; name: string }[] };
    expect(body.tools).toMatchObject([{ type: "web_search_20260318", name: "web_search" }]);
    expect(bodyOf(seen[0]).messages).toEqual([
      { role: "user", content: "Research Loman Brothers." },
    ]);
  });

  test("a paused turn is resumed with the content so far until it ends", async () => {
    let n = 0;
    const { provider, seen } = setup(() =>
      ++n === 1
        ? message([serverUse("s1"), result("s1", ["https://a.example/"])], {
            stop_reason: "pause_turn",
          })
        : message([cited("Done.", "https://a.example/", null, "q")]),
    );
    const out = await search(provider);
    expect(seen).toHaveLength(2);
    const second = bodyOf(seen[1]).messages;
    expect(second.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(((second[1]?.content ?? []) as { type: string }[]).map((b) => b.type)).toEqual([
      "server_tool_use",
      "web_search_tool_result",
    ]);
    expect(out.text).toBe("Done.");
    expect(out.sources.map((s) => s.url)).toEqual(["https://a.example/"]);
  });

  test("a resumed search runs in the container the paused turn was given", async () => {
    let n = 0;
    const { provider, seen } = setup(() =>
      ++n === 1
        ? message([serverUse("s1"), result("s1", ["https://a.example/"])], {
            stop_reason: "pause_turn",
            container: { id: "cont_1", expires_at: "2030-01-01T00:00:00Z" },
          })
        : message([cited("Done.", "https://a.example/", null, "q")]),
    );
    await search(provider);
    expect(bodyOf(seen[0])).not.toHaveProperty("container");
    expect(bodyOf(seen[1])).toMatchObject({ container: "cont_1" });
  });

  test("a turn still paused after the resumes throws a plain error", async () => {
    const { provider, seen } = setup(() =>
      message([serverUse("s1"), result("s1", ["https://a.example/"])], {
        stop_reason: "pause_turn",
      }),
    );
    const err = await fails(search(provider));
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(LlmOutputError);
    expect(err).not.toBeInstanceOf(QuotaExhausted);
    expect(err.message).toContain("paused");
    expect(seen.length).toBeGreaterThan(1);
  });

  test("a search answered without any source returns no sources", async () => {
    const { provider } = setup(() => message([text("I do not know.")]));
    expect((await search(provider)).sources).toEqual([]);
  });

  test("a search cut at max_tokens throws LlmOutputError", async () => {
    const { provider } = setup(() => message([text("half a")], { stop_reason: "max_tokens" }));
    const err = await fails(search(provider));
    expect(err).toBeInstanceOf(LlmOutputError);
    expect(err.message).toContain("max_tokens");
  });

  test("a refusal throws LlmOutputError and a 429 throws QuotaExhausted", async () => {
    const refused = setup(() => message([], { stop_reason: "refusal" }));
    expect(await fails(search(refused.provider))).toBeInstanceOf(LlmOutputError);
    const limited = setup(() =>
      Response.json(
        { type: "error", error: { type: "rate_limit_error", message: "slow" } },
        { status: 429 },
      ),
    );
    expect(await fails(search(limited.provider))).toBeInstanceOf(QuotaExhausted);
  });
});
