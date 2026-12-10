import { describe, expect, test } from "bun:test";
import { createCooldowns, createLimiter, nextLocalMidnight } from "@willy/harness";
import { STEPS } from "../src/plugins/step-schemas";
import { createDeepSeekSearchLimiter, deepseekSearch } from "../src/search/deepseek";
import { tavilySearch } from "../src/search/tavily";
import { wikidataLookup } from "../src/steps/wikidata";

const live = process.env.WILLY_LIVE_TESTS === "1";
const deepseekToken = process.env.WILLY_DEEPSEEK_API_TOKEN;
const tavilyToken = process.env.WILLY_TAVILY_API_TOKEN;

describe("live providers (WILLY_LIVE_TESTS=1)", () => {
  test.skipIf(!live)(
    "one Wikidata query answers with the documented shape",
    async () => {
      const result = await wikidataLookup("wikimediafoundation.org", {
        signal: AbortSignal.timeout(45_000),
        cooldowns: createCooldowns(),
      });
      expect(STEPS.wikidata_lookup.result.parse(result)).toEqual(result);
      expect(result.item?.id).toMatch(/^Q\d+$/);
    },
    60_000,
  );

  test.skipIf(!live || !tavilyToken)(
    "one Tavily search answers with the documented shape",
    async () => {
      const result = await tavilySearch(
        {
          query:
            '"Wikimedia Foundation" wikimediafoundation.org company employees headquarters founded',
          maxResults: 5,
          excludeDomains: ["wikimediafoundation.org"],
        },
        {
          token: tavilyToken ?? "",
          fetch,
          signal: AbortSignal.timeout(45_000),
          limiter: createLimiter({
            capability: "search:tavily",
            rpm: null,
            rpd: 1,
            resetAt: nextLocalMidnight,
          }),
          cooldowns: createCooldowns(),
        },
      );
      expect(STEPS.web_search.result.parse(result)).toEqual({ ...result, provider: "tavily" });
      expect(result.credits).toBeGreaterThanOrEqual(0);
    },
    60_000,
  );

  const deepseekDeps = () => ({
    token: deepseekToken ?? "",
    fetch,
    signal: AbortSignal.timeout(45_000),
    limiter: createDeepSeekSearchLimiter({ rpm: null, rpd: 2 }),
    cooldowns: createCooldowns(),
  });

  test.skipIf(!live || !deepseekToken)(
    "one DeepSeek search answers with the documented shape",
    async () => {
      const result = await deepseekSearch(
        {
          query:
            '"Wikimedia Foundation" wikimediafoundation.org company employees headquarters founded',
          maxResults: 5,
          excludeDomains: ["wikimediafoundation.org"],
        },
        deepseekDeps(),
      );
      expect(STEPS.web_search.result.parse({ ...result, provider: "deepseek" })).toEqual({
        ...result,
        provider: "deepseek",
      });
      expect(result.results.length).toBeGreaterThanOrEqual(1);
      expect(result.results.length).toBeLessThanOrEqual(5);
      for (const r of result.results) {
        const host = new URL(r.url).hostname;
        expect(
          host === "wikimediafoundation.org" || host.endsWith(".wikimediafoundation.org"),
        ).toBe(false);
      }
      expect(result.credits).toBe(1);
    },
    60_000,
  );

  test.skipIf(!live || !deepseekToken)(
    "a past-year DeepSeek search returns only results dated within the year",
    async () => {
      const result = await deepseekSearch(
        {
          query: '"Wikimedia Foundation" executive director interview OR podcast',
          maxResults: 10,
          excludeDomains: [],
          timeRange: "year",
        },
        deepseekDeps(),
      );
      const yearAgo = new Date();
      yearAgo.setUTCFullYear(yearAgo.getUTCFullYear() - 1);
      for (const r of result.results) {
        if (r.publishedAt)
          expect(new Date(r.publishedAt).getTime()).toBeGreaterThanOrEqual(yearAgo.getTime());
      }
    },
    60_000,
  );
});
