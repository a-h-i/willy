import { beforeEach, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { addManualCompany } from "../src/companies/manual";
import type { Db } from "../src/db/client";
import { companies, companySightings, evidence, settings, users } from "../src/db/schema";
import { type PipelineSeed, seedPipelines } from "../src/engine/seed";
import { PIPELINE_SEEDS } from "../src/pipelines/seeds";
import { edge, stepNode } from "./engine-fixtures";
import { captureLogs, testApp } from "./helpers";

const MANUAL_SEEDS = PIPELINE_SEEDS.filter((seed) => seed.slug === "manual");

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let db: Db;
let userId: string;

const send = (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

beforeEach(async () => {
  let user: { id: string };
  ({ app, db, user } = await testApp());
  userId = user.id;
  await seedPipelines(db, MANUAL_SEEDS);
});

interface Summary {
  id: string;
  name: string;
  version: number;
  seed?: string;
}

const pipelines = async () => (await (await send("GET", "/pipelines")).json()) as Summary[];

async function manualPipeline(): Promise<Summary> {
  const [manual] = (await pipelines()).filter((p) => p.name === "Manual");
  if (!manual) throw new Error("no Manual pipeline");
  return manual;
}

const addMany = (entries: unknown[]) => send("POST", "/manual/companies/batch", { entries });

describe("seeding pipelines", () => {
  test("seeding twice creates each seeded pipeline once", async () => {
    await seedPipelines(db, MANUAL_SEEDS);
    expect((await pipelines()).map((p) => p.name)).toEqual(["Manual"]);
  });

  test("a seeded pipeline a person saved is neither reseeded nor changed", async () => {
    const { id } = await manualPipeline();
    const doc = {
      nodes: [
        { id: "click", type: "click", config: {} },
        { id: "manual", type: "manual", config: {} },
      ],
      edges: [edge("click", "manual")],
    };
    expect((await send("PUT", `/pipelines/${id}`, { name: "By hand", doc })).status).toBe(200);

    await seedPipelines(db, MANUAL_SEEDS);
    expect(await pipelines()).toMatchObject([{ id, name: "By hand", version: 2 }]);
  });
});

describe("the pipeline list", () => {
  test("names the seed a seeded pipeline came from, also after it is renamed, and none for a person's own", async () => {
    const { id } = await manualPipeline();
    const doc = {
      nodes: [
        { id: "click", type: "click", config: {} },
        { id: "manual", type: "manual", config: {} },
      ],
      edges: [edge("click", "manual")],
    };
    await send("PUT", `/pipelines/${id}`, { name: "By hand", doc });
    await send("POST", "/pipelines", { name: "Mine", doc });

    const list = await pipelines();

    expect(list.find((p) => p.id === id)?.seed).toBe("manual");
    expect(list.find((p) => p.name === "Mine")?.seed).toBeUndefined();
  });
});

describe("seeds that cannot be created", () => {
  const click = { id: "click", type: "click", config: {} };
  const seed = (slug: string, doc: (idOf: (slug: string) => string) => unknown): PipelineSeed => ({
    slug,
    build: (idOf) => ({ name: slug, doc: doc(idOf) as never }),
  });
  const first = seed("first", () => ({ nodes: [click], edges: [] }));
  const listener = seed("listener", (idOf) => ({
    nodes: [
      {
        id: "sub",
        type: "subscribe",
        config: { outputs: [{ pipelineId: idOf("first"), nodeId: "out" }] },
      },
    ],
    edges: [],
  }));
  const last = seed("last", () => ({ nodes: [click], edges: [] }));
  const names = async () => (await pipelines()).map((p) => p.name).sort();

  test("a seed whose subscription is refused is logged and skipped, the others are seeded, and a later start retries it", async () => {
    const logs = captureLogs();
    await seedPipelines(db, [first, listener, last], { logger: logs.logger });
    expect(await names()).toEqual(["Manual", "first", "last"]);
    expect(logs.records().filter((r) => r.level === 50)).toMatchObject([{ slug: "listener" }]);

    const firstId = (await pipelines()).find((p) => p.name === "first")?.id;
    const withOutput = {
      nodes: [click, { id: "out", type: "output", config: {} }],
      edges: [edge("click", "out")],
    };
    expect(
      (await send("PUT", `/pipelines/${firstId}`, { name: "first", doc: withOutput })).status,
    ).toBe(200);
    await seedPipelines(db, [first, listener, last]);
    expect(await names()).toEqual(["Manual", "first", "last", "listener"]);
  });

  test("a seed built from a slug not seeded yet is logged and skipped, and seeded once that slug is", async () => {
    const logs = captureLogs();
    await seedPipelines(db, [listener, last], { logger: logs.logger });
    expect(await names()).toEqual(["Manual", "last"]);
    expect(logs.records().filter((r) => r.level === 50)).toMatchObject([{ slug: "listener" }]);

    const withOutput = {
      nodes: [click, { id: "out", type: "output", config: {} }],
      edges: [edge("click", "out")],
    };
    await seedPipelines(db, [seed("first", () => withOutput), listener]);
    expect(await names()).toEqual(["Manual", "first", "last", "listener"]);
  });

  test("an unreadable seed map is logged and nothing is seeded or overwritten", async () => {
    await db.update(settings).set({ value: "garbage" }).where(eq(settings.key, "seededPipelines"));
    const logs = captureLogs();
    await seedPipelines(db, [...MANUAL_SEEDS, last], { logger: logs.logger });
    expect(await names()).toEqual(["Manual"]);
    expect(logs.records().filter((r) => r.level === 50)).toHaveLength(1);
    const [stored] = await db.select().from(settings).where(eq(settings.key, "seededPipelines"));
    expect(stored?.value).toBe("garbage");
  });

  test("seeding from several starts at once creates each seeded pipeline once", async () => {
    await Promise.all(Array.from({ length: 4 }, () => seedPipelines(db, [...MANUAL_SEEDS, last])));
    expect(await names()).toEqual(["Manual", "last"]);
  });

  test("a seed whose document does not fit the node types is logged and skipped, the others are seeded, and a later start retries it", async () => {
    let broken = true;
    const flaky = seed("flaky", () =>
      broken
        ? { nodes: [{ id: "x", type: "nope", config: {} }], edges: [] }
        : { nodes: [click], edges: [] },
    );
    const logs = captureLogs();
    await seedPipelines(db, [flaky, last], { logger: logs.logger });
    expect(await names()).toEqual(["Manual", "last"]);
    expect(logs.records().filter((r) => r.level === 50)).toMatchObject([
      { slug: "flaky", issues: [{ path: "nodes.0.type" }] },
    ]);
    broken = false;
    await seedPipelines(db, [flaky, last]);
    expect(await names()).toEqual(["Manual", "flaky", "last"]);
  });
});

describe("Manual adds run the Manual pipeline", () => {
  test("a re-add by another person is refused as exists and leaves the first manual finding alone", async () => {
    const first = await send("POST", "/manual/companies", { domain: "acme.io" });
    expect(first.status).toBe(201);
    const { companyId } = (await first.json()) as { companyId: string };
    const [other] = await db
      .insert(users)
      .values({
        email: "biff@loman.example",
        name: "Biff",
        passwordHash: "x",
        createdAt: new Date(),
      })
      .returning({ id: users.id });
    if (!other) throw new Error("no user");

    const again = await addManualCompany(db, "acme.io", other.id, new Date());
    expect(typeof again === "object" && "issue" in again ? again.issue.code : again).toBe("exists");
    const manual = await db
      .select({ value: evidence.value })
      .from(evidence)
      .where(and(eq(evidence.entityId, companyId), eq(evidence.kind, "source.manual")));
    expect(manual).toEqual([{ value: { addedBy: userId } }]);
  });

  test("names from a batch are stored as company names", async () => {
    const res = await addMany([{ input: "acme.io", name: "Acme Inc" }, "beta.dev"]);
    expect(res.status).toBe(200);
    const rows = await db
      .select({ domain: companies.domain, name: companies.name })
      .from(companies)
      .orderBy(companies.domain);
    expect(rows).toEqual([
      { domain: "acme.io", name: "Acme Inc" },
      { domain: "beta.dev", name: "beta.dev" },
    ]);
  });

  test("a pipeline subscribed to the Manual pipeline gets a run per added company", async () => {
    const { id } = await manualPipeline();
    const doc = {
      nodes: [
        {
          id: "sub",
          type: "subscribe",
          config: { outputs: [{ pipelineId: id, nodeId: "manual" }] },
        },
        stepNode("b", "beta"),
      ],
      edges: [edge("sub", "b")],
    };
    const created = await send("POST", "/pipelines", { name: "Enrich", doc });
    const subscriber = ((await created.json()) as { id: string }).id;

    const res = await addMany(["acme.io", "beta.dev"]);
    const body = (await res.json()) as { results: { companyId: string }[] };
    for (const { companyId } of body.results) {
      const timeline = (await (
        await send("GET", `/entities/company/${companyId}/runs`)
      ).json()) as {
        pipelineId: string;
      }[];
      expect(timeline.filter((r) => r.pipelineId === subscriber)).toHaveLength(1);
    }
  });

  test.each([
    [
      "without a click trigger",
      {
        nodes: [
          { id: "daily", type: "cron", config: { everyMinutes: 60, enabled: false } },
          { id: "manual", type: "manual", config: {} },
        ],
        edges: [edge("daily", "manual")],
      },
      "the Manual pipeline has no click trigger",
    ],
    [
      "with a step before the manual node",
      {
        nodes: [
          { id: "click", type: "click", config: {} },
          stepNode("first", "alpha"),
          { id: "manual", type: "manual", config: {} },
        ],
        edges: [edge("click", "first"), edge("first", "manual")],
      },
      "the Manual pipeline did not finish in the request",
    ],
  ])(
    "a Manual pipeline saved %s refuses adds with 409 manual_pipeline and adds nothing",
    async (_, doc, reason) => {
      const { id } = await manualPipeline();
      expect((await send("PUT", `/pipelines/${id}`, { name: "Manual", doc })).status).toBe(200);

      const one = await send("POST", "/manual/companies", { domain: "acme.io" });
      expect(one.status).toBe(409);
      expect(await one.json()).toEqual({ error: "manual_pipeline", reason });
      const many = await addMany(["beta.dev"]);
      expect(many.status).toBe(409);

      expect(await db.select().from(companies)).toEqual([]);
      expect(await db.select().from(companySightings)).toEqual([]);
    },
  );
});
