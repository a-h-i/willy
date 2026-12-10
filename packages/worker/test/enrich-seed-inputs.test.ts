import { describe, expect, test } from "bun:test";
import { compileJsonSchema } from "@willy/shared/engine";
import { loadConfig } from "../src/config";
import { willyTools } from "../src/plugins";

const COMPANY = { domain: "acme.example", name: "Acme" };

/** The input each default enrich, github and posts pipeline node sends its tool. */
const SEEDED_INPUTS: [string, unknown][] = [
  ["enrich.dns", { domain: COMPANY.domain }],
  ["enrich.http", { domain: COMPANY.domain }],
  ["enrich.pages", { domain: COMPANY.domain, baseUrl: "https://acme.example/" }],
  ["enrich.subdomains", { domain: COMPANY.domain }],
  ["enrich.jobs", { ...COMPANY, careersLinks: ["https://acme.example/jobs"] }],
  ["enrich.jobs", { ...COMPANY, careersLinks: [] }],
  ["enrich.status", { ...COMPANY, statusLinks: ["https://status.acme.example"] }],
  ["facts.wikidata", { domain: COMPANY.domain }],
  ["enrich.github", { ...COMPANY, githubLinks: ["https://github.com/acme"] }],
  ["posts.feeds", { domain: COMPANY.domain, feeds: ["https://acme.example/feed.xml"] }],
  ["posts.feeds", { domain: COMPANY.domain, feeds: [] }],
  ["posts.hn", { domain: COMPANY.domain }],
];

describe("the seeded enrich pipelines' inputs", () => {
  test("each meets its tool's input schema", async () => {
    const tools = await willyTools({
      config: loadConfig({
        WILLY_API_URL: "http://api.test",
        WILLY_WORKER_TOKEN: "t",
        WILLY_GITHUB_TOKEN: "g",
      }),
      probe: async () => true,
    });
    for (const [toolName, input] of SEEDED_INPUTS) {
      const tool = tools.find((t) => t.declaration.name === toolName);
      if (!tool) throw new Error(`no tool ${toolName}`);
      const compiled = compileJsonSchema(tool.declaration.inputSchema);
      if (!compiled.ok) throw new Error(`${toolName}: ${compiled.error}`);
      expect({ toolName, ok: compiled.schema.safeParse(input).success }).toEqual({
        toolName,
        ok: true,
      });
    }
  });
});
