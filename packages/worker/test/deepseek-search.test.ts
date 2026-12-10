import { afterEach, describe, expect, test } from "bun:test";
import { createCooldowns } from "../src/cooldowns";
import type { WebSearchPayload } from "../src/plugins/step-schemas";
import { QuotaExhausted } from "../src/quota";
import { createDeepSeekSearchLimiter, deepseekSearch } from "../src/search/deepseek";
import { SearchFault } from "../src/search/web";
import { fakeSearchServer } from "./fake-search";

const TOKEN = "sk-test-0123456789";
const signal = new AbortController().signal;
const NOW = new Date("2026-12-04T10:00:00Z");
const now = () => NOW;

const request: WebSearchPayload = {
  query: '"Loman Brothers" loman.example company employees headquarters founded',
  maxResults: 5,
  excludeDomains: ["loman.example"],
};

const hit = (url: string, extra: Record<string, unknown> = {}) => ({
  url,
  title: "A title",
  snippet: "a snippet",
  summary: "a summary",
  content: "the page text",
  rerank_score: 1,
  date: null,
  ...extra,
});

let servers: { stop(): void }[] = [];

afterEach(() => {
  for (const s of servers) s.stop();
  servers = [];
});

function setup(answer: Parameters<typeof fakeSearchServer>[0]) {
  const server = fakeSearchServer(answer);
  servers.push(server);
  const cooldowns = createCooldowns({ now: () => NOW.getTime() });
  const deps = {
    token: TOKEN,
    fetch: server.fetch,
    signal,
    limiter: createDeepSeekSearchLimiter({ rpm: null, rpd: null }),
    cooldowns,
    now,
  };
  return { server, cooldowns, run: (req = request) => deepseekSearch(req, deps) };
}

const failure = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e as Error,
  );

describe("deepseekSearch", () => {
  test("a 200 sends the query, count 20 and need_content and maps summary, content, date and rerank_score", async () => {
    const { server, run } = setup(() =>
      Response.json({
        results: [
          hit("https://news.example/loman", {
            rerank_score: 2.5,
            date: "2026-11-30T08:00:00Z",
          }),
        ],
      }),
    );

    const result = await run();

    expect(server.seen[0]?.path).toBe("/v1/tools/search");
    expect(server.seen[0]?.body).toEqual({ query: request.query, count: 20, need_content: true });
    expect(server.seen[0]?.headers.get("Authorization")).toBe(`Bearer ${TOKEN}`);
    expect(result.results[0]).toEqual({
      url: "https://news.example/loman",
      title: "A title",
      snippet: "a summary",
      text: "the page text",
      score: 2.5,
      publishedAt: "2026-11-30T08:00:00Z",
    });
    expect(result.credits).toBe(1);
  });

  test("a year time range appends after:2025-12-04 to the query", async () => {
    const { server, run } = setup(() => Response.json({ results: [] }));

    await run({ ...request, timeRange: "year" });

    expect((server.seen[0]?.body as { query: string } | undefined)?.query).toBe(
      `${request.query} after:2025-12-04`,
    );
  });

  test("a 131-character query is cut so the query and its operator stay within 128", async () => {
    const { server, run } = setup(() => Response.json({ results: [] }));
    const query = "q".repeat(131);

    await run({ ...request, query, timeRange: "year" });
    await run({ ...request, query });

    const [withRange, without] = server.seen.map((r) => (r.body as { query: string }).query);
    expect(withRange?.length).toBeLessThanOrEqual(128);
    expect(withRange?.endsWith(" after:2025-12-04")).toBe(true);
    expect(without?.length).toBe(128);
  });

  test("own-site results are dropped and the others still fill maxResults", async () => {
    const results = [
      ...Array.from({ length: 12 }, (_, i) =>
        hit(`https://${i % 2 ? "www." : ""}loman.example/p${i}`),
      ),
      ...Array.from({ length: 8 }, (_, i) => hit(`https://other${i}.example/p`)),
    ];
    const { run } = setup(() => Response.json({ results }));

    const kept = (await run()).results;

    expect(kept).toHaveLength(5);
    for (const r of kept) {
      const host = new URL(r.url).hostname;
      expect(host === "loman.example" || host.endsWith(".loman.example")).toBe(false);
    }
  });

  test("an empty answer is a done search with no results and no credit", async () => {
    const { run, cooldowns } = setup(() => Response.json({ results: [] }));

    expect(await run()).toEqual({ results: [], credits: 0 });
    expect(cooldowns.isCooling("search:deepseek")).toBe(false);
  });

  test("a result without an http(s) URL is dropped; a null date, missing content and missing summary give no publishedAt, null text and the snippet field", async () => {
    const { run } = setup(() =>
      Response.json({
        results: [
          hit("ftp://files.example/x"),
          { url: "https://news.example/a", title: "T", snippet: "the snippet", date: null },
        ],
      }),
    );

    const { results } = await run();

    expect(results).toEqual([
      {
        url: "https://news.example/a",
        title: "T",
        snippet: "the snippet",
        text: null,
        score: 0,
      },
    ]);
  });

  test("401 is a rejected key", async () => {
    const { run } = setup(() => new Response("{}", { status: 401 }));

    const err = (await failure(run())) as QuotaExhausted;

    expect(err).toBeInstanceOf(QuotaExhausted);
    expect(err.capability).toBe("search:deepseek");
    expect(err.opts.rejectedKey).toBe(true);
  });

  test("402 is quota exhausted with the provider's message, the key redacted", async () => {
    const { run } = setup(() =>
      Response.json({ error: { message: `Insufficient Balance for ${TOKEN}` } }, { status: 402 }),
    );

    const err = (await failure(run())) as QuotaExhausted;

    expect(err).toBeInstanceOf(QuotaExhausted);
    expect(err.capability).toBe("search:deepseek");
    expect(err.message).toContain("Insufficient Balance");
    expect(err.message).toContain("[redacted]");
    expect(err.message).not.toContain(TOKEN);
  });

  test("429 with Retry-After 30 cools for 30 s", async () => {
    const { run } = setup(
      () => new Response("{}", { status: 429, headers: { "Retry-After": "30" } }),
    );
    const before = Date.now();

    const err = (await failure(run())) as QuotaExhausted;

    const at = err.opts.retryAfter?.getTime() ?? 0;
    expect(at).toBeGreaterThanOrEqual(before + 29_000);
    expect(at).toBeLessThanOrEqual(Date.now() + 31_000);
  });

  test("402 without a message still has a reason", async () => {
    const { run } = setup(() => new Response("{}", { status: 402 }));

    const err = (await failure(run())) as QuotaExhausted;

    expect(err.opts.reason).toBe("insufficient balance");
  });

  test("a non-string summary falls back to the snippet", async () => {
    const { run } = setup(() =>
      Response.json({ results: [hit("https://news.example/a", { summary: {} })] }),
    );

    const out = await run();

    expect(out.results[0]?.snippet).toBe("a snippet");
  });

  test("a network error is a fault without the key", async () => {
    const { server, run } = setup(() => Response.json({}));
    server.stop();

    const err = (await failure(run())) as Error;

    expect(err).toBeInstanceOf(SearchFault);
    expect(err.message).not.toContain(TOKEN);
  });

  test.each([408, 500])("%d is a fault without the key", async (status) => {
    const { run } = setup(() =>
      Response.json({ error: { message: `broken ${TOKEN}` } }, { status }),
    );

    const err = (await failure(run())) as Error;

    expect(err).toBeInstanceOf(SearchFault);
    expect(err.message).toContain(`deepseek search answered ${status}`);
    expect(err.message).not.toContain(TOKEN);
  });

  test("the key travels only in the Authorization header", async () => {
    const { server, run } = setup(() => Response.json({ results: [] }));

    await run();

    const seen = server.seen[0];
    expect(JSON.stringify(seen?.body)).not.toContain(TOKEN);
    expect(seen?.path).not.toContain(TOKEN);
  });
});
