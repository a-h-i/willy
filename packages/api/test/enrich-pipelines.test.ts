import { beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { companies, evidence, runs, sources } from "../src/db/schema";
import { seedPipelines } from "../src/engine/seed";
import { PIPELINE_SEEDS } from "../src/pipelines/seeds";
import { seedSources } from "../src/sources/seed";
import { createWorkerToken } from "../src/workers/tokens";
import { findingResult } from "./engine-fixtures";
import { captureLogs, testApp, workerApi } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let db: Db;
let token: string;
let manualId: string;

const TOOLS = [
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
];

beforeEach(async () => {
  ({ app, db } = await testApp());
  await seedSources(db);
  await seedPipelines(db, PIPELINE_SEEDS);
  const [manual] = await db.select().from(sources).where(eq(sources.kind, "manual"));
  if (!manual) throw new Error("no Manual source");
  manualId = manual.id;
  token = (await createWorkerToken(db, "w")).token;
});

const send = (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

interface Claimed {
  tool: string;
  input: Record<string, unknown>;
}

/** Claims every queued job and completes each with the findings `answers` has for its tool. */
async function drain(answers: Record<string, ReturnType<typeof findingResult>> = {}) {
  const api = workerApi(app, token, { capabilities: TOOLS.map((t) => `tool:${t}` as const) });
  const done: Claimed[] = [];
  for (;;) {
    const jobs = (await (await api.claim(20)).json()) as {
      id: string;
      leaseToken: string;
      payload: { call: { tool: string; input: Record<string, unknown> } };
    }[];
    if (jobs.length === 0) return done;
    for (const job of jobs) {
      const { tool, input } = job.payload.call;
      done.push({ tool, input });
      const res = await api.complete(job.id, job.leaseToken, answers[tool] ?? { findings: [] });
      expect(res.status).toBe(204);
    }
  }
}

const pipelineId = async (name: string) => {
  const list = (await (await send("GET", "/pipelines")).json()) as { id: string; name: string }[];
  const found = list.find((p) => p.name === name);
  if (!found) throw new Error(`no pipeline ${name}`);
  return found.id;
};

const stateOf = async (name: string) =>
  (
    await db
      .select()
      .from(runs)
      .where(eq(runs.pipelineId, await pipelineId(name)))
  ).map((r) => r.state);

const addCompany = async (domain = "acme.example") => {
  const res = await send("POST", `/sources/${manualId}/companies`, { domain });
  expect(res.status).toBe(201);
  const [company] = await db.select().from(companies).where(eq(companies.domain, domain));
  return company;
};

const toolsOf = (claimed: Claimed[]) => claimed.map((c) => c.tool).sort();

describe("default pipelines", () => {
  test("the sixteen pipelines exist once and a second seeding changes nothing", async () => {
    const names = async () =>
      ((await (await send("GET", "/pipelines")).json()) as { name: string }[])
        .map((p) => p.name)
        .sort();
    const before = await names();
    expect(before).toHaveLength(16);
    expect(before).toEqual(expect.arrayContaining(["Enrich and facts", "GitHub", "Posts"]));
    await seedPipelines(db, PIPELINE_SEEDS);
    expect(await names()).toEqual(before);
  });

  test("a Manual add starts Enrich and facts with the company's domain", async () => {
    await addCompany();
    expect(await stateOf("Enrich and facts")).toEqual(["running"]);
    const claimed = await drain();
    expect(toolsOf(claimed)).toEqual(expect.arrayContaining(["enrich.dns", "enrich.http"]));
    for (const tool of ["enrich.dns", "enrich.http"]) {
      expect(claimed.find((c) => c.tool === tool)?.input).toEqual({ domain: "acme.example" });
    }
  });

  test("a site leads to pages with its URL, then the fan-out and the output", async () => {
    await addCompany();
    const claimed = await drain({
      "enrich.http": findingResult("site.final_url", "https://app.acme.example/home"),
      "enrich.pages": {
        findings: [
          ...findingResult("site.links", {
            careers: ["https://acme.example/jobs"],
            github: [],
            status: ["https://status.acme.example"],
          }).findings,
          ...findingResult("site.feeds", { items: ["https://acme.example/feed.xml"] }).findings,
        ],
      },
    });
    expect(toolsOf(claimed)).toEqual(
      [
        "enrich.dns",
        "enrich.http",
        "enrich.pages",
        "enrich.subdomains",
        "enrich.jobs",
        "enrich.status",
        "facts.wikidata",
        "posts.feeds",
        "posts.hn",
      ].sort(),
    );
    const call = (tool: string) => claimed.find((c) => c.tool === tool)?.input;
    expect(call("enrich.pages")).toEqual({
      domain: "acme.example",
      baseUrl: "https://app.acme.example/home",
    });
    expect(call("enrich.jobs")).toEqual({
      domain: "acme.example",
      name: "acme.example",
      careersLinks: ["https://acme.example/jobs"],
    });
    expect(call("enrich.status")).toMatchObject({ statusLinks: ["https://status.acme.example"] });
    expect(call("posts.feeds")).toEqual({
      domain: "acme.example",
      feeds: ["https://acme.example/feed.xml"],
    });
    expect(await stateOf("Enrich and facts")).toEqual(["done"]);
    expect(await stateOf("Posts")).toEqual(["done"]);
    expect(await stateOf("GitHub")).toEqual(["done"]);
  });

  test("a company without a site skips the pages path and still finishes and delivers", async () => {
    await addCompany();
    const claimed = await drain();
    expect(toolsOf(claimed)).toEqual([
      "enrich.dns",
      "enrich.http",
      "facts.wikidata",
      "posts.feeds",
      "posts.hn",
    ]);
    expect(await stateOf("Enrich and facts")).toEqual(["done"]);
    expect(await stateOf("Posts")).toEqual(["done"]);
  });

  test("an earlier run's site does not send pages to a site this run did not find", async () => {
    const company = await addCompany();
    if (!company) throw new Error("no company");
    const earlier = (kind: string, value: unknown) => ({
      entityType: "company" as const,
      entityId: company.id,
      kind,
      value: value as never,
      sourceUrl: "https://acme.example/",
      seenAt: new Date("2026-11-01T00:00:00Z"),
      sourceKind: "step" as const,
    });
    await db
      .insert(evidence)
      .values([
        earlier("site.final_url", "https://dead.example/"),
        earlier("site.links", { careers: [], github: [], status: [] }),
      ]);
    const claimed = await drain();
    expect(toolsOf(claimed)).not.toContain("enrich.pages");
    expect(await stateOf("Enrich and facts")).toEqual(["done"]);
    const view = (await (await send("GET", `/entities/company/${company.id}/view`)).json()) as {
      findings: Record<string, unknown>;
    };
    expect(view.findings["site.links"]).toBeDefined();
  });

  test("posts.feeds gets an empty list when the site has no feeds", async () => {
    await addCompany();
    const claimed = await drain();
    expect(claimed.find((c) => c.tool === "posts.feeds")?.input).toEqual({
      domain: "acme.example",
      feeds: [],
    });
  });

  test("GitHub runs enrich.github only for a company that links to GitHub", async () => {
    await addCompany();
    const none = await drain();
    expect(toolsOf(none)).not.toContain("enrich.github");
    expect(await stateOf("GitHub")).toEqual(["done"]);

    await addCompany("beta.example");
    const claimed = await drain({
      "enrich.http": findingResult("site.final_url", "https://beta.example/"),
      "enrich.pages": findingResult("site.links", {
        careers: [],
        github: ["https://github.com/beta"],
        status: [],
      }),
    });
    expect(claimed.find((c) => c.tool === "enrich.github")?.input).toEqual({
      domain: "beta.example",
      name: "beta.example",
      githubLinks: ["https://github.com/beta"],
    });
  });

  test("a Manual pipeline without its manual node leaves enrich refused and its subscribers waiting", async () => {
    ({ app, db } = await testApp());
    await seedPipelines(
      db,
      PIPELINE_SEEDS.filter((seed) => seed.slug === "manual"),
    );
    const manualPipeline = await pipelineId("Manual");
    const doc = { nodes: [{ id: "click", type: "click", config: {} }], edges: [] };
    expect(
      (await send("PUT", `/pipelines/${manualPipeline}`, { name: "Manual", doc })).status,
    ).toBe(200);

    const { logger, records } = captureLogs();
    await seedPipelines(db, PIPELINE_SEEDS, { logger });

    const names = ((await (await send("GET", "/pipelines")).json()) as { name: string }[]).map(
      (p) => p.name,
    );
    expect(names).toHaveLength(11);
    expect(names).not.toContain("Enrich and facts");
    expect(names).not.toContain("GitHub");
    expect(names).not.toContain("Posts");
    const refused = records().filter((r) => r.level === 50);
    expect(refused.map((r) => [r.msg, r.slug])).toEqual([
      ["pipeline seed refused", "enrich"],
      ["pipeline seed waits for another", "github"],
      ["pipeline seed waits for another", "posts"],
      ["pipeline seed waits for another", "facts-read"],
      ["pipeline seed waits for another", "leader-contacts"],
    ]);
  });
});
