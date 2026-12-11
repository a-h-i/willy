import { describe, expect, test } from "bun:test";
import { pipelineDocSchemaFor } from "@willy/shared/engine";
import { NODE_TYPES } from "@willy/shared/nodes";
import { fitSeed, PIPELINE_SEEDS, researchSeed } from "../src/pipelines/seeds";

const services = [
  { slug: "web-design", name: "Web design", pitch: "Sites for small firms" },
  { slug: "seo", name: "SEO", pitch: "Search visibility" },
];

describe("the shared node catalogue", () => {
  test("accepts every seeded pipeline document", () => {
    const schema = pipelineDocSchemaFor(NODE_TYPES);
    const seeds = [...PIPELINE_SEEDS, researchSeed(services), fitSeed(services)];
    const idOf = (slug: string) =>
      `00000000-0000-4000-8000-${slug.length.toString().padStart(12, "0")}`;
    for (const seed of seeds) {
      const { doc } = seed.build(idOf);
      const result = schema.safeParse(doc);
      expect({ slug: seed.slug, issues: result.error?.issues }).toEqual({
        slug: seed.slug,
        issues: undefined,
      });
    }
  });
});
