import { expect, test } from "bun:test";
import type { z } from "zod";
import { RankingWeightsSchema } from "../src/leads";

test("ranking weights default and have typed inputs", () => {
  const input: z.input<typeof RankingWeightsSchema> = { qualifyCutoff: 60 };
  // @ts-expect-error region weights are numbers, not unknown
  const bad: z.input<typeof RankingWeightsSchema> = { regions: { europe: "high" } };
  expect(bad).toBeDefined();
  const parsed = RankingWeightsSchema.parse({ ...input });
  expect(parsed.qualifyCutoff).toBe(60);
  expect(parsed.regions.us_canada).toBe(0.8);
  expect(parsed.teamSize["201+"]).toBe(1);
  expect(RankingWeightsSchema.safeParse({ regions: { europe: 2 } }).success).toBe(false);
});
