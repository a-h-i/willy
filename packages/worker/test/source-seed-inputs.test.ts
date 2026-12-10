import { describe, expect, test } from "bun:test";
import { compileJsonSchema } from "@willy/shared/engine";
import { loadConfig } from "../src/config";
import { willyTools } from "../src/plugins";
import { seededCalls } from "./seed-inputs";

describe("the seeded source pipelines' inputs", () => {
  test("each meets its tool's input schema", async () => {
    const tools = await willyTools({
      config: loadConfig({ WILLY_API_URL: "http://api.test", WILLY_WORKER_TOKEN: "t" }),
    });
    const calls = seededCalls().filter((c) => c.tool.startsWith("source."));
    expect(calls).toHaveLength(8);
    for (const { pipeline, tool: toolName, input } of calls) {
      const tool = tools.find((t) => t.declaration.name === toolName);
      if (!tool) throw new Error(`${pipeline}: no tool ${toolName}`);
      const compiled = compileJsonSchema(tool.declaration.inputSchema);
      if (!compiled.ok) throw new Error(`${pipeline}: ${compiled.error}`);
      expect({ pipeline, ok: compiled.schema.safeParse(input).success }).toEqual({
        pipeline,
        ok: true,
      });
    }
  });
});
