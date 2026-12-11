import { describe, expect, test } from "bun:test";
import { compileJsonSchema } from "@willy/shared/engine";
import { loadConfig } from "../src/config";
import { loadTools, willyTools } from "../src/plugins";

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
  "site.pages": {
    valid: { domain: "acme.example", baseUrl: "https://acme.example/" },
    lane: "deterministic",
    wrong: { domain: "acme.example" },
  },
  "enrich.subdomains": { valid: { domain: "acme.example" }, lane: "deterministic", wrong: {} },
  "enrich.jobs": {
    valid: { domain: "acme.example", name: "Acme", careersLinks: ["https://acme.example/careers"] },
    lane: "deterministic",
    wrong: { domain: "acme.example", name: "Acme", careersLinks: "https://acme.example/careers" },
  },
  "enrich.github": {
    valid: { domain: "acme.example", name: "Acme", githubLinks: [] },
    lane: "metered_api",
    wrong: { domain: "acme.example", githubLinks: [] },
  },
  "enrich.status": {
    valid: { domain: "acme.example", name: "Acme", statusLinks: ["https://status.acme.example"] },
    lane: "deterministic",
    wrong: {
      domain: "acme.example",
      name: "Acme",
      statusLinks: Array.from({ length: 6 }, () => "https://status.acme.example"),
    },
  },
  "facts.wikidata": { valid: { domain: "acme.example" }, lane: "deterministic", wrong: {} },
  "web.search": {
    valid: { query: "acme", maxResults: 5, excludeDomains: ["acme.example"], timeRange: "year" },
    lane: "metered_api",
    wrong: { query: "acme", maxResults: 50 },
  },
  "posts.feeds": {
    valid: { domain: "acme.example", feeds: ["https://acme.example/feed"] },
    lane: "deterministic",
    wrong: { domain: "acme.example", feeds: "https://acme.example/feed" },
  },
  "posts.hn": { valid: { domain: "acme.example" }, lane: "deterministic", wrong: {} },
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

  const NO_BINARY = [
    "enrich.github",
    "enrich.jobs",
    "enrich.status",
    "facts.wikidata",
    "web.search",
    "posts.feeds",
    "posts.hn",
  ];

  test("a tool is left out when a binary it needs is missing", async () => {
    expect(await names(async (bin) => bin !== "httpx")).toEqual(
      [...NO_BINARY, "enrich.dns", "enrich.pages", "site.pages"].sort(),
    );
    expect(await names(async (bin) => bin !== "dnsx")).toEqual(
      [...NO_BINARY, "enrich.http", "enrich.pages", "site.pages"].sort(),
    );
    expect(await names(async (bin) => bin !== "subfinder")).toEqual(
      [...NO_BINARY, "enrich.dns", "enrich.http", "enrich.pages", "site.pages"].sort(),
    );
    expect(await names(async (bin) => bin !== "willy-trafilatura")).toEqual(
      [...NO_BINARY, "enrich.dns", "enrich.http", "enrich.subdomains"].sort(),
    );
  });

  test("web.search is left out without a Tavily or DeepSeek key, and offered with either", async () => {
    const without = await names(async () => true, config({ WILLY_GITHUB_TOKEN: "ghp_x" }));
    expect(without).not.toContain("web.search");
    for (const key of ["WILLY_TAVILY_API_TOKEN", "WILLY_DEEPSEEK_API_TOKEN"]) {
      expect(await names(async () => true, config({ [key]: "k" }))).toContain("web.search");
    }
  });

  test("enrich.github is left out without a GitHub token", async () => {
    const plain = await names(async () => true, config());
    expect(plain).not.toContain("enrich.github");
    expect(plain).toContain("enrich.jobs");
  });

  test("the tools left out are named with what each needs", async () => {
    const { leftOut } = await loadTools({
      config: config(),
      probe: async (bin) => bin !== "subfinder" && bin !== "httpx",
    });
    expect(leftOut).toEqual([
      { name: "enrich.http", needs: "httpx" },
      { name: "enrich.subdomains", needs: "subfinder, httpx" },
      { name: "enrich.github", needs: "WILLY_GITHUB_TOKEN" },
      { name: "web.search", needs: "WILLY_TAVILY_API_TOKEN or WILLY_DEEPSEEK_API_TOKEN" },
    ]);
    expect((await loadTools({ config: fullConfig(), probe: async () => true })).leftOut).toEqual(
      [],
    );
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
