import { describe, expect, test } from "bun:test";
import { createCooldowns } from "../src/cooldowns";
import { STEPS } from "../src/plugins/step-schemas";
import { QuotaExhausted } from "../src/quota";
import { hnSearch } from "../src/steps/hn-search";
import fixture from "./fixtures/posts/hn-search.json";

const signal = new AbortController().signal;

function fakeFetch(respond: () => Response) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return respond();
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), { status: 200, ...init });

const deps = (fetch: typeof globalThis.fetch, cooldowns = createCooldowns()) => ({
  fetch,
  signal,
  cooldowns,
  spacingMs: 0,
});

describe("hnSearch", () => {
  test("ten stories map to post items with platform hn", async () => {
    const { fetch, calls } = fakeFetch(() => json(fixture));

    const result = await hnSearch("loman.example", deps(fetch));

    expect(result.stories).toHaveLength(10);
    expect(result.stories[0]).toEqual({
      url: "https://loman.example/news/1",
      title: "Loman Brothers: story 1",
      author: "biff1",
      text: "We & our customers",
      publishedAt: "2026-11-01T09:30:00.000Z",
      platform: "hn",
      companyFeed: false,
    });
    expect(STEPS.hn_search.result.parse(result)).toEqual(result);
    const [call] = calls;
    const url = new URL(call?.url ?? "");
    expect(url.origin + url.pathname).toBe("https://hn.algolia.com/api/v1/search_by_date");
    expect(url.searchParams.get("query")).toBe('"loman.example"');
    expect(url.searchParams.get("hitsPerPage")).toBe("20");
    expect(call?.init?.redirect).toBe("error");
  });

  test("stories without a link, off the domain or with a bad link are left out", async () => {
    const hits = [
      { ...fixture.hits[0], url: null },
      { ...fixture.hits[1], url: "https://notloman.example/x" },
      { ...fixture.hits[2], url: "javascript:alert(1)" },
      { ...fixture.hits[3], url: "https://www.loman.example/ok" },
    ];
    const { fetch } = fakeFetch(() => json({ ...fixture, hits }));

    const { stories } = await hnSearch("loman.example", deps(fetch));

    expect(stories.map((s) => s.url)).toEqual(["https://www.loman.example/ok"]);
  });

  test("ten own stories survive among twenty mixed hits", async () => {
    const own = Array.from({ length: 12 }, (_, i) => ({
      ...fixture.hits[0],
      objectID: `own${i}`,
      url: `https://loman.example/n/${i}`,
    }));
    const other = Array.from({ length: 8 }, (_, i) => ({
      ...fixture.hits[0],
      objectID: `other${i}`,
      url: `https://huawei-loman.example/n/${i}`,
    }));
    const hits = [...other.slice(0, 4), ...own, ...other.slice(4)];
    const { fetch } = fakeFetch(() => json({ ...fixture, hits }));

    const { stories } = await hnSearch("loman.example", deps(fetch));

    expect(stories.map((s) => s.url)).toEqual(
      own.slice(0, 10).map((h) => `https://loman.example/n/${own.indexOf(h)}`),
    );
  });

  test("deeper subdomains match; hyphenated and suffixed lookalikes do not", async () => {
    const urls = [
      "https://blog.eng.loman.example/a",
      "https://evil-loman.example/b",
      "https://loman.example.evil.io/c",
      "https://loman.example/d",
    ];
    const hits = urls.map((url, i) => ({ ...fixture.hits[0], objectID: `h${i}`, url }));
    const { fetch } = fakeFetch(() => json({ ...fixture, hits }));

    const { stories } = await hnSearch("loman.example", deps(fetch));

    expect(stories.map((s) => s.url)).toEqual([
      "https://blog.eng.loman.example/a",
      "https://loman.example/d",
    ]);
  });

  test("long fields are cut to the schema without splitting a surrogate pair", async () => {
    const hit = {
      ...fixture.hits[0],
      title: `${"a".repeat(299)}😀😀`,
      story_text: `${"b".repeat(499)}😀`,
      author: "c".repeat(200),
    };
    const { fetch } = fakeFetch(() => json({ ...fixture, hits: [hit] }));

    const result = await hnSearch("loman.example", deps(fetch));

    expect(result.stories[0]?.title).toBe("a".repeat(299));
    expect(result.stories[0]?.text).toBe("b".repeat(499));
    expect(STEPS.hn_search.result.parse(result)).toEqual(result);
  });

  test("429 cools job:hn_search with the Retry-After time", async () => {
    const { fetch } = fakeFetch(
      () => new Response("slow down", { status: 429, headers: { "Retry-After": "120" } }),
    );
    const before = Date.now();

    const err = await hnSearch("loman.example", deps(fetch)).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(QuotaExhausted);
    const quota = err as QuotaExhausted;
    expect(quota.capability).toBe("job:hn_search");
    const wait = (quota.opts.retryAfter?.getTime() ?? 0) - before;
    expect(wait).toBeGreaterThanOrEqual(119_000);
    expect(wait).toBeLessThanOrEqual(121_000);
  });

  test("a non-200 status throws an ordinary error", async () => {
    const { fetch } = fakeFetch(() => new Response("bad gateway", { status: 502 }));

    const err = await hnSearch("loman.example", deps(fetch)).catch((e: unknown) => e);

    expect(err).not.toBeInstanceOf(QuotaExhausted);
    expect((err as Error).message).toContain("502");
  });

  test("a success clears the cooldown backoff", async () => {
    const cooldowns = createCooldowns();
    cooldowns.start("job:hn_search");
    const { fetch } = fakeFetch(() => json({ ...fixture, hits: [] }));

    await hnSearch("loman.example", deps(fetch, cooldowns));

    expect(cooldowns.isCooling("job:hn_search")).toBe(false);
  });

  test("the signal cancels the request", async () => {
    const ctl = new AbortController();
    const fetch = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
          once: true,
        });
        ctl.abort(new DOMException("stopped", "AbortError"));
      })) as unknown as typeof globalThis.fetch;

    const err = await hnSearch("loman.example", { ...deps(fetch), signal: ctl.signal }).catch(
      (e: unknown) => e,
    );

    expect((err as Error).name).toBe("AbortError");
  });
});
