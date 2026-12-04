import { describe, expect, test } from "bun:test";
import { createEolLookup, EOL_PRODUCTS } from "../src/plugins/enrich/eol";

const live = process.env.WILLY_LIVE_TESTS === "1";
const signal = new AbortController().signal;

describe("endoflife.date product slugs (WILLY_LIVE_TESTS=1)", () => {
  test.skipIf(!live)(
    "every mapped slug returns releases with a name and isEol",
    async () => {
      const lookup = createEolLookup();
      for (const slug of new Set(Object.values(EOL_PRODUCTS))) {
        const releases = await lookup(slug, signal);
        expect(releases?.length, slug).toBeGreaterThan(0);
        for (const r of releases ?? []) {
          expect(typeof r.name).toBe("string");
          expect(typeof r.isEol).toBe("boolean");
        }
      }
    },
    120_000,
  );
});
