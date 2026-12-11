import { describe, expect, test } from "bun:test";
import { compileJsonSchema } from "@willy/shared/engine";
import { loadConfig } from "../src/config";
import { willyTools } from "../src/plugins";
import { seededCalls } from "./seed-inputs";

describe("the seeded enrich, github and posts pipelines' inputs", () => {
  test("each meets its tool's input schema, with and without links", async () => {
    const tools = await willyTools({
      config: loadConfig({
        WILLY_API_URL: "http://api.test",
        WILLY_WORKER_TOKEN: "t",
        WILLY_GITHUB_TOKEN: "g",
        WILLY_TAVILY_API_TOKEN: "s",
      }),
      probe: async () => true,
    });
    const calls = seededCalls().filter((c) => !c.tool.startsWith("source."));
    expect(new Set(calls.map((c) => c.tool))).toEqual(
      new Set([
        "enrich.dns",
        "enrich.http",
        "enrich.pages",
        "enrich.subdomains",
        "enrich.jobs",
        "enrich.status",
        "facts.wikidata",
        "enrich.github",
        "posts.feeds",
        "posts.hn",
        "web.search",
        "site.pages",
      ]),
    );
    for (const { pipeline, node, tool: toolName, input } of calls) {
      const tool = tools.find((t) => t.declaration.name === toolName);
      if (!tool) throw new Error(`no tool ${toolName}`);
      const compiled = compileJsonSchema(tool.declaration.inputSchema);
      if (!compiled.ok) throw new Error(`${toolName}: ${compiled.error}`);
      const where = `${pipeline}/${node}`;
      expect({ where, ok: compiled.schema.safeParse(input).success }).toEqual({ where, ok: true });
    }
  });
});
