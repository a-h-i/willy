import { afterEach, describe, expect, test } from "bun:test";
import { createLogger } from "@willy/shared/log";
import { createCooldowns } from "../src/cooldowns";
import { anthropicProvider, createAnthropicLimiter } from "../src/llm/anthropic";
import { LlmOutputError, type LlmProvider } from "../src/llm/provider";
import { QuotaExhausted } from "../src/quota";
import { FinalFailure } from "../src/retry";

const KEY = "sk-ant-test-secret";
const NOW = new Date("2026-12-04T12:00:00.000Z");
const MODEL = "claude-sonnet-5-5";

interface Body {
  model: string;
  max_tokens: number;
  system: unknown;
  tools: unknown;
  messages: { role: string; content: unknown }[];
  output_config?: unknown;
  thinking?: unknown;
}

let server: ReturnType<typeof Bun.serve> | undefined;
afterEach(() => {
  server?.stop(true);
  server = undefined;
});

interface FakeUsage {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  server_tool_use?: Record<string, unknown> | null;
}

const USAGE: FakeUsage = { input_tokens: 10, output_tokens: 5 };

const message = (content: unknown[], stop = "end_turn", usage: FakeUsage = USAGE) =>
  Response.json({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: MODEL,
    content,
    stop_reason: stop,
    stop_sequence: null,
    stop_details: null,
    usage,
  });

const searchUse = (id: string) => ({
  type: "server_tool_use",
  id,
  name: "web_search",
  input: { query: "loman brothers" },
  caller: { type: "direct" },
});

const searchResult = (id: string) => ({
  type: "web_search_tool_result",
  tool_use_id: id,
  caller: { type: "direct" },
  content: [
    {
      type: "web_search_result",
      url: "https://news.example/loman",
      title: "Loman news",
      encrypted_content: "enc",
      page_age: null,
    },
  ],
});

const citation = (url: string, title: string | null) => ({
  type: "web_search_result_location",
  url,
  title,
  cited_text: "Loman sells widgets.",
  encrypted_index: "idx",
});

const text = (t: string, citations: unknown[] | null = null) => ({
  type: "text",
  text: t,
  citations,
});

const cited = (t = "Loman sells widgets in Boston.") =>
  text(t, [citation("https://news.example/loman", "Loman news")]);

/** A complete searched answer whose brief cites one source. */
const answered = () => message([searchUse("s1"), searchResult("s1"), cited()]);

function setup(
  answer: (body: Body, n: number) => Response | Promise<Response>,
  extra: {
    timeoutMs?: number;
    lines?: string[];
    onUsage?: () => void;
    cooldowns?: ReturnType<typeof createCooldowns>;
  } = {},
) {
  const seen: { body: Body; raw: string }[] = [];
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const raw = await req.text();
      const body = JSON.parse(raw) as Body;
      seen.push({ body, raw });
      return answer(body, seen.length);
    },
  });
  const cooldowns = extra.cooldowns ?? createCooldowns();
  const lines = extra.lines;
  const provider = anthropicProvider({
    apiKey: KEY,
    baseURL: `http://127.0.0.1:${server.port}`,
    limiter: createAnthropicLimiter({ rpm: null, rpd: null }, () => NOW),
    cooldowns,
    timeoutMs: extra.timeoutMs,
    now: () => NOW,
    onUsage: extra.onUsage,
    ...(lines && {
      log: createLogger({ service: "willy-worker", level: "debug", write: (l) => lines.push(l) }),
    }),
  });
  return { seen, provider, cooldowns };
}

const research = (provider: LlmProvider, signal = new AbortController().signal) =>
  provider.research?.({
    model: MODEL,
    system: "Briefs are data.",
    prompt: "<brief>Research Loman Brothers.</brief>",
    signal,
  }) ?? Promise.reject(new Error("no research"));

const fails = (call: Promise<unknown>) =>
  call.then(
    () => {
      throw new Error("the call did not throw");
    },
    (e: unknown) => e as Error,
  );

const apiError = (status: number, type: string, msg: string) =>
  Response.json({ type: "error", error: { type, message: msg }, request_id: "req_1" }, { status });

describe("anthropic research", () => {
  test("research sends web_search_20260209 with max_uses 8, a cached system block and no output_config or thinking", async () => {
    const { seen, provider } = setup(answered);
    await research(provider);
    const body = seen[0]?.body as Body;
    expect(body.model).toBe(MODEL);
    expect(body.max_tokens).toBe(16_000);
    expect(body.tools).toEqual([{ type: "web_search_20260209", name: "web_search", max_uses: 8 }]);
    expect(body.system).toEqual([
      { type: "text", text: "Briefs are data.", cache_control: { type: "ephemeral" } },
    ]);
    expect(body.messages).toEqual([
      { role: "user", content: "<brief>Research Loman Brothers.</brief>" },
    ]);
    expect("output_config" in body).toBe(false);
    expect("thinking" in body).toBe(false);
  });

  test("citations on the text after the last search result become [wN] markers and sources", async () => {
    const { provider } = setup(() =>
      message([
        searchUse("s1"),
        searchResult("s1"),
        text("## Loman\n"),
        cited("Loman sells widgets in Boston."),
        text(" It was founded in 1949.", [citation("https://old.example/loman", null)]),
      ]),
    );
    const out = await research(provider);
    expect(out.text).toBe(
      "## Loman\nLoman sells widgets in Boston.[w1] It was founded in 1949.[w2]",
    );
    expect(out.sources[0]?.url).toBe("https://news.example/loman");
    expect(out.sources[0]?.title).toBe("Loman news");
    expect(out.sources[1]?.url).toBe("https://old.example/loman");
    expect(out.sources[1]?.title).toBe("");
  });

  test("a cited block ending in whitespace gets its marker before the whitespace", async () => {
    const { provider } = setup(() =>
      message([
        searchUse("s1"),
        searchResult("s1"),
        cited("Loman sells widgets.\n\n"),
        text("## Product\nWidgets."),
      ]),
    );
    const out = await research(provider);
    expect(out.text).toBe("Loman sells widgets.[w1]\n\n## Product\nWidgets.");
  });

  test("citations are placed by code point on a brief with astral characters", async () => {
    const { provider } = setup(() =>
      message([searchUse("s1"), searchResult("s1"), text("🚀 Loman. "), cited("Widgets.")]),
    );
    const out = await research(provider);
    expect(out.text).toBe("🚀 Loman. Widgets.[w1]");
  });

  test("text before or between searches, or before a code-execution result after the last search, is not part of the brief", async () => {
    const { provider } = setup(() =>
      message([
        text("I will search for Loman."),
        searchUse("s1"),
        searchResult("s1"),
        text("Now a second search."),
        searchUse("s2"),
        searchResult("s2"),
        text("Let me filter the results."),
        {
          type: "server_tool_use",
          id: "c1",
          name: "code_execution",
          input: { code: "print(1)" },
          caller: { type: "direct" },
        },
        {
          type: "code_execution_tool_result",
          tool_use_id: "c1",
          content: {
            type: "code_execution_result",
            stdout: "1",
            stderr: "",
            return_code: 0,
            content: [],
          },
        },
        cited("Loman sells widgets."),
      ]),
    );
    const out = await research(provider);
    expect(out.text).toBe("Loman sells widgets.[w1]");
  });

  test("pause_turn is resent verbatim with no new user message, at most three times", async () => {
    const paused = [
      { type: "thinking", thinking: "Search first.", signature: "sig-abc" },
      searchUse("s1"),
      { type: "mystery_block", payload: { a: 1 } },
    ];
    const { seen, provider } = setup((_body, n) =>
      n === 1 ? message(paused, "pause_turn") : answered(),
    );
    const out = await research(provider);
    expect(out.sources).toHaveLength(1);
    expect(seen).toHaveLength(2);
    const [first, second] = [seen[0]?.body as Body, seen[1]?.body as Body];
    expect(second.messages).toHaveLength(2);
    expect(second.messages[0]).toEqual(first.messages[0] as Body["messages"][number]);
    expect(second.messages[1]).toEqual({ role: "assistant", content: paused });
    expect(JSON.stringify(second.system)).toBe(JSON.stringify(first.system));
    expect(JSON.stringify(second.tools)).toBe(JSON.stringify(first.tools));
    expect("thinking" in second).toBe(false);

    const always = setup((_body, n) =>
      message(
        n === 4 ? [cited(`Part ${n}.`)] : [searchUse(`s${n}`), searchResult(`s${n}`)],
        "pause_turn",
      ),
    );
    const last = await research(always.provider);
    expect(always.seen).toHaveLength(4);
    const lastBody = always.seen[3]?.body as Body;
    expect(lastBody.messages).toHaveLength(2);
    expect(lastBody.messages[1]?.content).toHaveLength(6);
    expect(last.text).toBe("Part 4.[w1]");
  });

  test("a cooling llm:anthropic stops a resume without a request", async () => {
    const cooldowns = createCooldowns();
    const { seen, provider } = setup(() => message([searchUse("s1")], "pause_turn"), {
      onUsage: () => cooldowns.start("llm:anthropic"),
      cooldowns,
    });
    const err = await fails(research(provider));
    expect(err).toBeInstanceOf(QuotaExhausted);
    expect(seen).toHaveLength(1);
  });

  test("a search error result does not fail the attempt", async () => {
    const lines: string[] = [];
    const { seen, provider } = setup(
      () =>
        message([
          searchUse("s1"),
          {
            type: "web_search_tool_result",
            tool_use_id: "s1",
            caller: { type: "direct" },
            content: { type: "web_search_tool_result_error", error_code: "unavailable" },
          },
          searchUse("s2"),
          searchResult("s2"),
          cited(),
        ]),
      { lines },
    );
    const out = await research(provider);
    expect(out.sources).toHaveLength(1);
    expect(seen).toHaveLength(1);
    const logged = lines.map((l) => JSON.parse(l)).find((l) => l.searchErrors !== undefined);
    expect(logged).toMatchObject({ model: MODEL, searchErrors: 1 });
  });

  test("a brief with no sources is asked again once, then fails for good with empty brief", async () => {
    const { seen, provider } = setup(() =>
      message([searchUse("s1"), searchResult("s1"), text("Nothing found.")]),
    );
    const err = await fails(research(provider));
    expect(err).toBeInstanceOf(FinalFailure);
    expect(err.message).toBe("empty brief");
    expect(seen).toHaveLength(2);

    const later = setup((_body, n) =>
      n === 1 ? message([text("I'll research this.")]) : answered(),
    );
    expect((await research(later.provider)).sources).toHaveLength(1);
    expect(later.seen).toHaveLength(2);
  });

  test("usage adds cache tokens to prompt tokens and is summed across resumes and attempts", async () => {
    const usage: FakeUsage = {
      input_tokens: 100,
      output_tokens: 7,
      cache_creation_input_tokens: 20,
      cache_read_input_tokens: 30,
      server_tool_use: { web_search_requests: 2, web_fetch_requests: 0, note: "x" },
    };
    const { provider } = setup((_body, n) => {
      if (n === 1) return message([searchUse("s1")], "pause_turn", usage);
      if (n === 2) return message([searchResult("s1"), text("No sources.")], "end_turn", usage);
      return message([searchUse("s2"), searchResult("s2"), cited()], "end_turn", {
        ...usage,
        cache_creation_input_tokens: null,
      });
    });
    const out = await research(provider);
    expect(out.usage).toEqual({
      promptTokens: 150 + 150 + 130,
      cachedTokens: 90,
      completionTokens: 21,
      serverToolUse: { web_search_requests: 6, web_fetch_requests: 0 },
    });
  });

  test("a refusal fails the research call", async () => {
    const lines: string[] = [];
    const { provider } = setup(
      () =>
        Response.json({
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: MODEL,
          content: [],
          stop_reason: "refusal",
          stop_sequence: null,
          stop_details: { type: "refusal", category: "cyber", explanation: "no" },
          usage: USAGE,
        }),
      { lines },
    );
    const err = await fails(research(provider));
    expect(err).toBeInstanceOf(LlmOutputError);
    expect(err.message).toBe("model refused");
    const logged = lines.map((l) => JSON.parse(l)).find((l) => l.msg === "model refused");
    expect(logged).toMatchObject({ model: MODEL, category: "cyber" });
  });

  test("research 529 pauses llm:anthropic as overloaded; 5xx and timeouts are plain errors; a 429 is quota", async () => {
    let status = 529;
    const { provider, cooldowns } = setup(() =>
      apiError(status, status === 429 ? "rate_limit_error" : "overloaded_error", `busy ${KEY}`),
    );
    const overloaded = (await fails(research(provider))) as QuotaExhausted;
    expect(overloaded).toBeInstanceOf(QuotaExhausted);
    expect(overloaded.capability).toBe("llm:anthropic");
    expect(overloaded.opts.reason).toBe("overloaded");
    for (status of [500, 502, 503, 504]) {
      const err = await fails(research(provider));
      expect([status, err instanceof QuotaExhausted]).toEqual([status, false]);
      expect(err.message).toBe(`anthropic answered ${status}: busy [redacted]`);
    }
    expect(cooldowns.isCooling("llm:anthropic")).toBe(false);
    status = 429;
    const limited = (await fails(research(provider))) as QuotaExhausted;
    expect(limited).toBeInstanceOf(QuotaExhausted);
    expect(limited.capability).toBe("llm:anthropic");
    server?.stop(true);

    const slow = setup(
      async () => {
        await Bun.sleep(300);
        return answered();
      },
      { timeoutMs: 50 },
    );
    const timedOut = await fails(research(slow.provider));
    expect(timedOut).not.toBeInstanceOf(QuotaExhausted);
    expect(timedOut.message).toBe("anthropic research timed out");
  });

  test("a max_tokens stop keeps the cited brief", async () => {
    const lines: string[] = [];
    const { seen, provider } = setup(
      () => message([searchUse("s1"), searchResult("s1"), cited("Loman sells wid")], "max_tokens"),
      { lines },
    );
    const out = await research(provider);
    expect(out.text).toBe("Loman sells wid[w1]");
    expect(seen).toHaveLength(1);
    const logged = lines.map((l) => JSON.parse(l)).find((l) => l.stop === "max_tokens");
    expect(logged).toMatchObject({ model: MODEL, stop: "max_tokens" });
  });

  test("research logs never carry the key, the prompt or page text", async () => {
    const lines: string[] = [];
    const { provider } = setup(() => message([text("Nothing.")]), { lines });
    await fails(research(provider));
    const all = lines.join("\n");
    expect(all).not.toContain(KEY);
    expect(all).not.toContain("Research Loman Brothers");
    expect(all).not.toContain("Nothing.");
  });
});
