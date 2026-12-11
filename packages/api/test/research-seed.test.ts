import { beforeEach, describe, expect, test } from "bun:test";
import { compileJsonSchema } from "@willy/shared/engine";
import type { Db } from "../src/db/client";
import { seedPipelines } from "../src/engine/seed";
import { renderTemplate } from "../src/engine/template";
import { RESEARCH_SCHEMA, researchSystem } from "../src/pipelines/prompts/research";
import { PIPELINE_SEEDS, researchSeed } from "../src/pipelines/seeds";
import { seedSources } from "../src/sources/seed";
import { captureLogs, testApp } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let db: Db;

beforeEach(async () => {
  ({ app, db } = await testApp());
  await seedSources(db);
});

const json = async (path: string) => (await app.request(path)).json();

const crowd = Array.from({ length: 60 }, (_, i) => ({
  name: `Service number ${i} ${"n".repeat(150)}`,
  pitch: i === 3 ? `{{{name}}} ${"p".repeat(3000)}` : "p".repeat(3000),
}));

describe("the research seed", () => {
  test("any number of long services is seeded, and a pitch with braces renders as text", async () => {
    const logs = captureLogs();
    await seedPipelines(db, [...PIPELINE_SEEDS, researchSeed(crowd)], { logger: logs.logger });

    expect(logs.records().filter((r) => r.level === 50)).toEqual([]);
    const list = (await json("/pipelines")) as { id: string; name: string }[];
    const research = list.find((p) => p.name === "Research and traits");
    expect(research).toBeDefined();
    const detail = (await json(`/pipelines/${research?.id}`)) as {
      doc: { nodes: { id: string; config: { system?: string } }[] };
    };
    const system = detail.doc.nodes.find((n) => n.id === "research")?.config.system ?? "";
    expect(system).toContain("40 more buyer situations");
    expect(
      renderTemplate(system, {
        entity: null,
        view: {},
        results: {},
        trigger: null,
        seenAt: {},
        now: new Date(),
      }),
    ).toContain("{ { {name}}}");
  });

  test("its system text holds no `{{` whatever the services say", () => {
    const system = researchSystem([
      { name: "{{", pitch: "{ {{ {{{ {{{{ a { {{name}}" },
      { name: "{{{x}}}", pitch: "{" },
    ]);
    expect(system).not.toContain("{{");
  });
});

describe("the research brief's schema", () => {
  test("refuses a markdown, title or quote that runs on", () => {
    const compiled = compileJsonSchema(RESEARCH_SCHEMA);
    if (!compiled.ok) throw new Error(compiled.error);
    const source = { n: 1, url: "https://acme.example/", title: "t", quote: "q" };
    const answer = (markdown: string, over: Record<string, unknown> = {}) => ({
      markdown,
      sources: [{ ...source, ...over }],
    });
    const ok = (value: unknown) => compiled.schema.safeParse(value).success;
    expect(ok(answer("m".repeat(20_000)))).toBe(true);
    expect(ok(answer("m".repeat(20_001)))).toBe(false);
    expect(ok(answer("m", { title: "t".repeat(301) }))).toBe(false);
    expect(ok(answer("m", { quote: "q".repeat(301) }))).toBe(false);
  });
});
