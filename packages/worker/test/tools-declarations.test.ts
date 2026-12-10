import { describe, expect, test } from "bun:test";
import { compileJsonSchema } from "@willy/shared/engine";
import { loadConfig } from "../src/config";
import { willyTools } from "../src/plugins";

const config = (env: Record<string, string> = {}) =>
  loadConfig({ WILLY_API_URL: "http://api.test", WILLY_WORKER_TOKEN: "t", ...env });

const fullConfig = () => config({ WILLY_GITHUB_TOKEN: "ghp_x", WILLY_TAVILY_API_TOKEN: "tvly-x" });

/** Per tool: an input it accepts, its lane, and one it refuses. */
const TABLE: Record<string, { valid: object; lane: string; wrong: object }> = {
  "enrich.dns": { valid: { domain: "acme.example" }, lane: "deterministic", wrong: {} },
  "enrich.pages": {
    valid: { domain: "acme.example", baseUrl: "https://acme.example/" },
    lane: "deterministic",
    wrong: { domain: "acme.example" },
  },
  "enrich.http": { valid: { domain: "acme.example" }, lane: "deterministic", wrong: { domain: 1 } },
};

describe("declarations of the enrich, facts and posts tools", () => {
  test("each inputSchema compiles, accepts a valid input and refuses a wrong one", async () => {
    const tools = (await willyTools({ config: fullConfig(), probe: async () => true })).filter(
      (t) => !t.declaration.name.startsWith("source."),
    );
    expect(tools.map((t) => t.declaration.name).sort()).toEqual(Object.keys(TABLE).sort());
    for (const { declaration } of tools) {
      const row = TABLE[declaration.name];
      if (!row) throw new Error(`no row for ${declaration.name}`);
      const compiled = compileJsonSchema(declaration.inputSchema);
      if (!compiled.ok) throw new Error(`${declaration.name}: ${compiled.error}`);
      expect(compiled.schema.safeParse(row.valid).success).toBe(true);
      expect(compiled.schema.safeParse(row.wrong).success).toBe(false);
      expect(declaration).toMatchObject({ version: "1", sideEffect: false, lane: row.lane });
      expect(declaration.description.length).toBeGreaterThan(10);
    }
  });
});

describe("gating", () => {
  const names = async (probe: (bin: string) => Promise<boolean>, cfg = fullConfig()) =>
    (await willyTools({ config: cfg, probe }))
      .map((t) => t.declaration.name)
      .filter((n) => !n.startsWith("source."))
      .sort();

  test("a tool is left out when a binary it needs is missing", async () => {
    expect(await names(async (bin) => bin !== "httpx")).toEqual(["enrich.dns", "enrich.pages"]);
    expect(await names(async (bin) => bin !== "dnsx")).toEqual(["enrich.http", "enrich.pages"]);
    expect(await names(async (bin) => bin !== "willy-trafilatura")).toEqual([
      "enrich.dns",
      "enrich.http",
    ]);
  });

  test("every binary is probed once", async () => {
    const asked: string[] = [];
    await names(async (bin) => {
      asked.push(bin);
      return true;
    });
    expect(asked.sort()).toEqual([...new Set(asked)].sort());
  });
});
