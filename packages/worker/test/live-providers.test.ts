import { describe, expect, test } from "bun:test";
import { JOBS } from "@willy/shared";
import { createCooldowns } from "../src/cooldowns";
import { wikidataLookup } from "../src/steps/wikidata";

const live = process.env.WILLY_LIVE_TESTS === "1";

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
});
