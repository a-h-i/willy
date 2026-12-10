import { describe, expect, test } from "bun:test";
import { createCooldowns } from "../src/cooldowns";
import { STEPS } from "../src/plugins/step-schemas";
import { QuotaExhausted } from "../src/quota";
import { wikidataLookup } from "../src/steps/wikidata";
import empty from "./fixtures/providers/wikidata-empty.json";
import errorBody from "./fixtures/providers/wikidata-error.json";
import org from "./fixtures/providers/wikidata-org.json";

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
    headers: { "Content-Type": "application/sparql-results+json" },
    ...init,
  });

const deps = (fetch: typeof globalThis.fetch, cooldowns = createCooldowns()) => ({
  fetch,
  signal,
  cooldowns,
  spacingMs: 0,
});

describe("wikidataLookup", () => {
  test("an organisation item yields inception, country and leaders", async () => {
    const { fetch, calls } = fakeFetch(() => json(org));

    const result = await wikidataLookup("loman.example", deps(fetch));

    expect(result).toEqual({
      item: {
        id: "Q4242",
        employees: 85,
        employeesAsOf: "2024-06-30",
        inception: "1949-02-10T00:00:00Z",
        hqCountry: "US",
        leaders: [
          { name: "Biff Loman", role: "ceo" },
          { name: "Willy Loman", role: "founder" },
          { name: "Ben Loman", role: "founder" },
        ],
      },
    });
    expect(STEPS.wikidata_lookup.result.parse(result)).toEqual(result);
    const [call] = calls;
    const url = new URL(call?.url ?? "");
    expect(url.origin + url.pathname).toBe("https://query.wikidata.org/sparql");
    const query = url.searchParams.get("query") ?? "";
    for (const site of [
      "http://loman.example",
      "http://loman.example/",
      "https://loman.example",
      "https://loman.example/",
      "http://www.loman.example",
      "http://www.loman.example/",
      "https://www.loman.example",
      "https://www.loman.example/",
    ]) {
      expect(query).toContain(`<${site}>`);
    }
    expect(query).toContain("wd:Q43229");
    expect(call?.init?.redirect).toBe("error");
  });

  test("no item yields item null", async () => {
    const { fetch } = fakeFetch(() => json(empty));

    expect(await wikidataLookup("loman.example", deps(fetch))).toEqual({ item: null });
  });

  test("an error in a 200 body throws an ordinary error", async () => {
    const { fetch } = fakeFetch(() => json(errorBody));

    const err = await wikidataLookup("loman.example", deps(fetch)).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(QuotaExhausted);
    expect((err as Error).message).toContain("query-too-busy");
  });

  test("429 throws QuotaExhausted for job:wikidata_lookup with the Retry-After time", async () => {
    const { fetch } = fakeFetch(
      () => new Response("slow down", { status: 429, headers: { "Retry-After": "120" } }),
    );
    const before = Date.now();

    const err = await wikidataLookup("loman.example", deps(fetch)).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(QuotaExhausted);
    const quota = err as QuotaExhausted;
    expect(quota.capability).toBe("job:wikidata_lookup");
    const wait = (quota.opts.retryAfter?.getTime() ?? 0) - before;
    expect(wait).toBeGreaterThanOrEqual(119_000);
    expect(wait).toBeLessThanOrEqual(121_000);
  });

  test("a non-200 status throws an ordinary error", async () => {
    const { fetch } = fakeFetch(() => new Response("bad gateway", { status: 502 }));

    const err = await wikidataLookup("loman.example", deps(fetch)).catch((e: unknown) => e);

    expect(err).not.toBeInstanceOf(QuotaExhausted);
    expect((err as Error).message).toContain("502");
  });

  test("an aborted signal cancels the request", async () => {
    const ctl = new AbortController();
    const fetch = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
          once: true,
        });
        ctl.abort(new DOMException("stopped", "AbortError"));
      })) as unknown as typeof globalThis.fetch;

    const err = await wikidataLookup("loman.example", {
      ...deps(fetch),
      signal: ctl.signal,
    }).catch((e: unknown) => e);

    expect((err as Error).name).toBe("AbortError");
  });

  test("a success clears the cooldown backoff", async () => {
    const cooldowns = createCooldowns();
    cooldowns.start("job:wikidata_lookup");
    const { fetch } = fakeFetch(() => json(empty));

    await wikidataLookup("loman.example", deps(fetch, cooldowns));

    expect(cooldowns.isCooling("job:wikidata_lookup")).toBe(false);
  });

  test("P452 industry labels in en, ro, el and ar come back English first, at most 10", async () => {
    const binding = (value: string, lang?: string) => ({
      item: { type: "uri", value: "http://www.wikidata.org/entity/Q4242" },
      p: { type: "literal", value: "industry" },
      value: { type: "literal", value, ...(lang ? { "xml:lang": lang } : {}) },
    });
    const body = {
      head: { vars: ["item", "p", "value", "asOf"] },
      results: {
        bindings: [
          binding("transport", "ro"),
          binding("μεταφορές", "el"),
          binding("نقل", "ar"),
          binding("logistics", "en"),
          binding("Logistics", "en"),
          binding("transport", "en"),
          ...Array.from({ length: 8 }, (_, i) => binding(`industrie ${i}`, "ro")),
          binding("  ", "en"),
        ],
      },
    };
    const { fetch, calls } = fakeFetch(() => json(body));

    const result = await wikidataLookup("loman.example", deps(fetch));

    expect(result.item?.industries).toEqual([
      "logistics",
      "transport",
      "industrie 0",
      "industrie 1",
      "industrie 2",
      "industrie 3",
      "industrie 4",
      "industrie 5",
      "industrie 6",
      "industrie 7",
    ]);
    expect(STEPS.wikidata_lookup.result.parse(result)).toEqual(result);
    const query = new URL(calls[0]?.url ?? "").searchParams.get("query") ?? "";
    expect(query).toContain("wdt:P452");
    for (const lang of ["en", "ro", "el", "ar"]) expect(query).toContain(`"${lang}"`);
  });
});
