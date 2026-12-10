import { describe, expect, test } from "bun:test";
import { createCooldowns } from "../src/cooldowns";
import { createLimiter, nextLocalMidnight } from "../src/net/limits";
import { STEPS } from "../src/plugins/step-schemas";
import { QuotaExhausted } from "../src/quota";
import { tavilySearch } from "../src/search/tavily";
import fixture from "./fixtures/providers/tavily-search.json";

const TOKEN = "tvly-test-0123456789";
const signal = new AbortController().signal;

interface Call {
  url: string;
  init: RequestInit | undefined;
}

function fakeFetch(respond: () => Response) {
  const calls: Call[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return respond();
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
    ...init,
  });

const providerError = (status: number, error: string, headers: Record<string, string> = {}) =>
  json(
    { detail: { error } },
    { status, headers: { "Content-Type": "application/json", ...headers } },
  );

const request = {
  query: '"Loman Brothers" loman.example company employees headquarters founded',
  maxResults: 5,
  excludeDomains: ["loman.example"],
};

function deps(fetch: typeof globalThis.fetch, cooldowns = createCooldowns()) {
  const limiter = createLimiter({
    capability: "search:tavily",
    rpm: null,
    rpd: null,
    resetAt: nextLocalMidnight,
  });
  return { token: TOKEN, fetch, signal, limiter, cooldowns };
}

const failure = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e as Error,
  );

describe("tavilySearch", () => {
  test("a 200 maps results and credits", async () => {
    const { fetch, calls } = fakeFetch(() => json(fixture));

    const result = await tavilySearch(request, deps(fetch));

    expect(result).toEqual({
      results: [
        {
          url: "https://directory.example/companies/loman-brothers",
          title: "Loman Brothers - Company Profile",
          snippet:
            "Loman Brothers is a New England sales company founded in 1949 with about 85 employees, headquartered in Boston.",
          text: "Loman Brothers\nFounded: 1949\nEmployees: 85\nHeadquarters: Boston, Massachusetts",
          score: 0.91,
          publishedAt: "2025-06-30",
        },
        {
          url: "https://news.example/2025/loman-board",
          title: "Willy Loman joins Loman Brothers board",
          snippet: "Willy Loman, a travelling salesman for 34 years, joins the board.",
          text: null,
          score: 0.62,
        },
      ],
      credits: 1,
    });
    expect(STEPS.web_search.result.parse(result)).toEqual({ ...result, provider: "tavily" });
    const [call] = calls;
    expect(call?.url).toBe("https://api.tavily.com/search");
    expect(call?.init?.method).toBe("POST");
    expect(JSON.parse(String(call?.init?.body))).toEqual({
      query: request.query,
      search_depth: "basic",
      max_results: 5,
      include_raw_content: "text",
      include_usage: true,
      exclude_domains: ["loman.example"],
    });
  });

  test("a time range is sent as time_range", async () => {
    const { fetch, calls } = fakeFetch(() => json(fixture));

    await tavilySearch({ ...request, timeRange: "year" }, deps(fetch));

    expect(JSON.parse(String(calls[0]?.init?.body)).time_range).toBe("year");
  });

  test("a result without an http(s) URL is dropped and a 400-character title is cut to 300", async () => {
    const long = {
      ...fixture,
      results: [
        {
          title: "x".repeat(400),
          url: "https://dir.example/a",
          content: "s".repeat(2000),
          score: 1,
          raw_content: "t".repeat(25_000),
        },
        { title: "no url", content: "c", score: 0.5 },
        { title: "mail", url: "mailto:biff@loman.example", content: "c", score: 0.5 },
        { title: "bad", url: "not a url", content: "c", score: 0.5 },
      ],
    };
    const { fetch } = fakeFetch(() => json(long));

    const result = await tavilySearch(request, deps(fetch));

    expect(result.results).toHaveLength(1);
    const [first] = result.results;
    expect(first?.title).toHaveLength(300);
    expect(first?.snippet).toHaveLength(1500);
    expect(first?.text).toHaveLength(20_000);
    expect(STEPS.web_search.result.parse(result)).toEqual({ ...result, provider: "tavily" });
  });

  test("a title or snippet cut at an emoji keeps the pair whole", async () => {
    const emoji = "\u{1F4BC}";
    const body = {
      ...fixture,
      results: [
        {
          title: `${"x".repeat(299)}${emoji}`,
          url: "https://dir.example/a",
          content: `${"s".repeat(1499)}${emoji}`,
          score: 1,
          raw_content: null,
        },
      ],
    };
    const { fetch } = fakeFetch(() => json(body));

    const [first] = (await tavilySearch(request, deps(fetch))).results;

    expect(first?.title).toBe("x".repeat(299));
    expect(first?.snippet).toBe("s".repeat(1499));
  });

  test("a text cut at an emoji keeps the pair whole", async () => {
    const emoji = "\u{1F4BC}";
    const body = {
      ...fixture,
      results: [
        {
          title: "t",
          url: "https://dir.example/a",
          content: "c",
          score: 1,
          raw_content: `${"r".repeat(19_999)}${emoji}`,
        },
      ],
    };
    const { fetch } = fakeFetch(() => json(body));

    const [first] = (await tavilySearch(request, deps(fetch))).results;

    expect(first?.text).toBe("r".repeat(19_999));
  });

  test("the job schema takes only http(s) result URLs", () => {
    const result = (url: string) => ({
      results: [{ url, title: "t", snippet: "s", text: null, score: 1 }],
      credits: 1,
    });
    expect(STEPS.web_search.result.safeParse(result("https://dir.example/a")).success).toBe(true);
    for (const url of ["javascript:alert(1)", "data:text/html,hi", "ftp://files.example/a"]) {
      expect(STEPS.web_search.result.safeParse(result(url)).success).toBe(false);
    }
  });

  test("429 with Retry-After 30 cools for 30 s", async () => {
    const cooldowns = createCooldowns();
    const { fetch } = fakeFetch(() => providerError(429, "slow down", { "Retry-After": "30" }));

    const err = await failure(tavilySearch(request, deps(fetch, cooldowns)));

    expect(err).toBeInstanceOf(QuotaExhausted);
    const quota = err as QuotaExhausted;
    expect(quota.capability).toBe("search:tavily");
    cooldowns.start(quota.capability, quota.opts);
    const wait = (cooldowns.until("search:tavily")?.getTime() ?? 0) - Date.now();
    expect(wait).toBeGreaterThan(28_000);
    expect(wait).toBeLessThanOrEqual(30_000);
  });

  test.each([432, 433])("%d is quota", async (status) => {
    const { fetch } = fakeFetch(() =>
      providerError(status, "This request exceeds your plan's set usage limit."),
    );

    const err = await failure(tavilySearch(request, deps(fetch)));

    expect(err).toBeInstanceOf(QuotaExhausted);
    expect((err as QuotaExhausted).capability).toBe("search:tavily");
    expect((err as QuotaExhausted).opts.rejectedKey).toBeFalsy();
  });

  test("401 is a rejected key", async () => {
    const { fetch } = fakeFetch(() =>
      providerError(401, "Unauthorized: missing or invalid API key."),
    );

    const err = await failure(tavilySearch(request, deps(fetch)));

    expect(err).toBeInstanceOf(QuotaExhausted);
    expect((err as QuotaExhausted).opts.rejectedKey).toBe(true);
  });

  test("a 500 is an ordinary error", async () => {
    const { fetch } = fakeFetch(() => providerError(500, "[500] Internal server error"));

    const err = await failure(tavilySearch(request, deps(fetch)));

    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(QuotaExhausted);
    expect(err?.message).toContain("500");
    expect(err?.message).toContain("Internal server error");
  });

  test("no error message contains the token", async () => {
    for (const status of [400, 401, 429, 432, 500]) {
      const { fetch } = fakeFetch(() => providerError(status, `bad key ${TOKEN} given`));
      const err = await failure(tavilySearch(request, deps(fetch)));
      expect(err?.message).not.toContain(TOKEN);
    }
  });

  test("the request carries the token only in the Authorization header", async () => {
    const { fetch, calls } = fakeFetch(() => json(fixture));

    await tavilySearch(request, deps(fetch));

    const [call] = calls;
    const headers = new Headers(call?.init?.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(call?.url).not.toContain(TOKEN);
    expect(String(call?.init?.body)).not.toContain(TOKEN);
    for (const [name, value] of headers) {
      if (name !== "authorization") expect(value).not.toContain(TOKEN);
    }
  });

  test("a success ends the key's cooldown", async () => {
    const cooldowns = createCooldowns();
    const { fetch } = fakeFetch(() => json(fixture));
    let ended = false;
    const watched = {
      ...cooldowns,
      succeeded: (c: string) => {
        ended = c === "search:tavily";
      },
    };

    await tavilySearch(request, deps(fetch, watched));

    expect(ended).toBe(true);
  });

  test("a cooling key makes no request", async () => {
    const cooldowns = createCooldowns();
    cooldowns.start("search:tavily");
    const { fetch, calls } = fakeFetch(() => json(fixture));

    const err = await failure(tavilySearch(request, deps(fetch, cooldowns)));

    expect(err).toBeInstanceOf(QuotaExhausted);
    expect(calls).toHaveLength(0);
  });
});
