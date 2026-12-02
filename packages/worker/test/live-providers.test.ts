import { describe, expect, test } from "bun:test";
import { JOBS } from "@willy/shared";
import { createCooldowns } from "../src/cooldowns";
import { createLimiter, nextLocalMidnight } from "../src/net/limits";
import { tavilySearch } from "../src/search/tavily";
import { wikidataLookup } from "../src/steps/wikidata";

const live = process.env.WILLY_LIVE_TESTS === "1";
const tavilyToken = process.env.WILLY_TAVILY_API_TOKEN;

describe("live providers (WILLY_LIVE_TESTS=1)", () => {
  test.skipIf(!live)(
    "one Wikidata query answers with the documented shape",
    async () => {
      const result = await wikidataLookup("wikimediafoundation.org", {
        signal: AbortSignal.timeout(45_000),
        cooldowns: createCooldowns(),
      });
      expect(JOBS.wikidata_lookup.result.parse(result)).toEqual(result);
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
      expect(JOBS.search_tavily.result.parse(result)).toEqual(result);
      expect(result.credits).toBeGreaterThanOrEqual(0);
    },
    60_000,
  );
});
