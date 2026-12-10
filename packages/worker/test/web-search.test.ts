import { describe, expect, test } from "bun:test";
import { type CooldownEvent, createCooldowns } from "../src/cooldowns";
import type { SearchProvider } from "../src/plugins/step-schemas";
import { QuotaExhausted } from "../src/quota";
import { type Searcher, SearchFault, type SearchOutcome, webSearch } from "../src/search/web";

const T0 = Date.parse("2026-12-04T10:00:00Z");
const request = { query: '"Loman Brothers" loman.example', maxResults: 5, excludeDomains: [] };
const outcome: SearchOutcome = {
  results: [
    {
      url: "https://news.example/loman",
      title: "Loman",
      snippet: "Loman Brothers",
      text: null,
      score: 0.5,
    },
  ],
  credits: 1,
};

/** A searcher that counts its calls and answers with `answer`. */
function searcher(provider: SearchProvider, answer: () => Promise<SearchOutcome>) {
  const counted = {
    calls: 0,
    provider,
    capability: `search:${provider}`,
    search: () => {
      counted.calls++;
      return answer();
    },
  } satisfies Searcher & { calls: number };
  return counted;
}

function setup() {
  const events: CooldownEvent[] = [];
  const cooldowns = createCooldowns({ now: () => T0, onStart: (e) => events.push(e) });
  const run = (searchers: Searcher[]) =>
    webSearch(request, { searchers, cooldowns, signal: new AbortController().signal });
  return { events, cooldowns, run };
}

const failure = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e as Error,
  );

describe("web search over the searcher chain", () => {
  test("the first searcher answers and the result names its provider", async () => {
    const { run } = setup();
    const deepseek = searcher("deepseek", async () => outcome);
    const tavily = searcher("tavily", async () => outcome);

    expect(await run([deepseek, tavily])).toEqual({ ...outcome, provider: "deepseek" });
    expect(tavily.calls).toBe(0);
  });

  test("a quota answer cools that searcher and the same job runs on the next", async () => {
    const { run, cooldowns } = setup();
    const deepseek = searcher("deepseek", async () => {
      throw new QuotaExhausted("search:deepseek");
    });
    const tavily = searcher("tavily", async () => outcome);

    expect(await run([deepseek, tavily])).toEqual({ ...outcome, provider: "tavily" });
    expect(cooldowns.isCooling("search:deepseek")).toBe(true);
    expect(tavily.calls).toBe(1);
  });

  test("a cooldown event carries the searcher's reason", async () => {
    const { run, events } = setup();
    const deepseek = searcher("deepseek", async () => {
      throw new QuotaExhausted("search:deepseek", { reason: "insufficient balance" });
    });

    await run([deepseek, searcher("tavily", async () => outcome)]);

    expect(events[0]?.reason).toBe("insufficient balance");
  });

  test("a fault cools the searcher for 60 s without an event and the same job runs on the next", async () => {
    const { run, cooldowns, events } = setup();
    const deepseek = searcher("deepseek", async () => {
      throw new SearchFault("deepseek search answered 503");
    });
    const tavily = searcher("tavily", async () => outcome);

    expect(await run([deepseek, tavily])).toEqual({ ...outcome, provider: "tavily" });
    expect(cooldowns.until("search:deepseek")).toEqual(new Date(T0 + 60_000));
    expect(events).toEqual([]);
    await run([deepseek, tavily]);
    expect(deepseek.calls).toBe(1);
  });

  test("a fault of the only searcher fails the job and cools nothing", async () => {
    const { run, cooldowns } = setup();
    const deepseek = searcher("deepseek", async () => {
      throw new SearchFault("deepseek search answered 503");
    });

    await expect(run([deepseek])).rejects.toThrow("deepseek search answered 503");
    expect(cooldowns.isCooling("search:deepseek")).toBe(false);
  });

  test("a cooling searcher is skipped without a call", async () => {
    const { run, cooldowns } = setup();
    cooldowns.start("search:deepseek");
    const deepseek = searcher("deepseek", async () => outcome);
    const tavily = searcher("tavily", async () => outcome);

    expect((await run([deepseek, tavily])).provider).toBe("tavily");
    expect(deepseek.calls).toBe(0);
  });

  test("with every searcher cooling the job is refused quietly as search:web until the earliest cooldown ends", async () => {
    const { run, events } = setup();
    const deepseek = searcher("deepseek", async () => {
      throw new QuotaExhausted("search:deepseek", { retryAfter: new Date(T0 + 60_000) });
    });
    const tavily = searcher("tavily", async () => {
      throw new QuotaExhausted("search:tavily", { retryAfter: new Date(T0 + 30_000) });
    });

    const err = await failure(run([deepseek, tavily]));

    expect(err).toBeInstanceOf(QuotaExhausted);
    const quota = err as QuotaExhausted;
    expect(quota.capability).toBe("search:web");
    expect(quota.opts.retryAfter).toEqual(new Date(T0 + 30_000));
    expect(quota.opts.quiet).toBe(true);
    expect(events.map((e) => e.capability)).toEqual(["search:deepseek", "search:tavily"]);
  });

  test("the refusal carries the last searcher's reason into the job error", async () => {
    const { run } = setup();
    const deepseek = searcher("deepseek", async () => {
      throw new QuotaExhausted("search:deepseek", { reason: "insufficient balance" });
    });
    const tavily = searcher("tavily", async () => {
      throw new QuotaExhausted("search:tavily", { rejectedKey: true });
    });

    const quota = (await failure(run([deepseek, tavily]))) as QuotaExhausted;

    expect(quota.message).toBe("search:web quota exhausted: search:tavily key rejected");
    expect(quota.opts.reason).toBe("search:tavily key rejected");
  });

  test("a refusal from searchers already cooling has no reason", async () => {
    const { run, cooldowns } = setup();
    cooldowns.start("search:deepseek");
    cooldowns.start("search:tavily");

    const quota = (await failure(
      run([searcher("deepseek", async () => outcome)]),
    )) as QuotaExhausted;

    expect(quota.opts.reason).toBeUndefined();
  });

  test("an ordinary error fails the job without trying the next searcher", async () => {
    const { run } = setup();
    const deepseek = searcher("deepseek", async () => {
      throw new Error("boom");
    });
    const tavily = searcher("tavily", async () => outcome);

    await expect(run([deepseek, tavily])).rejects.toThrow("boom");
    expect(tavily.calls).toBe(0);
  });
});
