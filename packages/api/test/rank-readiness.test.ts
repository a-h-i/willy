import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ReadinessDetail } from "@willy/shared";
import type { EntityRef, JsonValue } from "@willy/shared/engine";
import { and, asc, eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { evidence, leads, readiness, runNodes, runs, services } from "../src/db/schema";
import { startRun } from "../src/engine";
import { latestReadiness } from "../src/leads/readiness";
import { createMcpToken } from "../src/users/mcp-tokens";
import { createWorkerToken } from "../src/workers/tokens";
import { insertCompany } from "./engine-fixtures";
import { captureRefresh, testApp, workerApi } from "./helpers";
import { callTool } from "./mcp-helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];
type Node = { id: string; type: string; config: JsonValue };

const NOW = new Date("2026-12-01T10:00:00.000Z");
const MODEL = "llm:ollama:qwen3:32b";
const SITE = "https://acme.example";

let app: App;
let anon: App;
let db: Db;
let userId: string;
let company: EntityRef;
let api: ReturnType<typeof workerApi>;
let team: string;
let refresh: ReturnType<typeof captureRefresh> | undefined;
let clock: Date;
const serviceIds: Record<string, string> = {};

const send = (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const ref = (evidenceId: string) => evidenceId.replaceAll("-", "").slice(0, 12);

beforeEach(async () => {
  let user: { id: string };
  clock = NOW;
  ({ app, anon, db, user } = await testApp({ now: () => clock }));
  userId = user.id;
  company = await insertCompany(db);
  api = workerApi(app, (await createWorkerToken(db, "w")).token, { capabilities: [MODEL] });
  const rows = await db
    .insert(services)
    .values([
      {
        slug: "audit",
        name: "Cloud audit",
        pitch: "We audit cloud bills",
        targetSignals: ["Runs Kubernetes", "Hiring SREs"],
        active: true,
      },
      { slug: "advice", name: "Advice", pitch: "We advise", active: true },
      { slug: "paused", name: "Paused", pitch: "Not offered now", active: false },
    ])
    .returning({ id: services.id, slug: services.slug });
  for (const row of rows) serviceIds[row.slug] = row.id;
  const res = await send("POST", `/entities/company/${company.id}/evidence`, {
    kind: "wikidata.team_size",
    value: { count: 40 },
    source: { url: `${SITE}/about` },
  });
  team = ((await res.json()) as { evidenceId: string }).evidenceId;
});

afterEach(() => refresh?.restore());

const points = (id: string, n: number, service?: string, condition = "true"): Node => ({
  id,
  type: "rule",
  config: {
    label: id,
    condition,
    effect: { kind: "points", points: n },
    ...(service ? { service } : {}),
  },
});
const disqualify = (id: string, service?: string): Node => ({
  id,
  type: "rule",
  config: {
    label: id,
    condition: "true",
    effect: { kind: "disqualify" },
    ...(service ? { service } : {}),
  },
});
const fit = (service: string): Node => ({
  id: `fit_${service}`,
  type: "fit",
  config: { service, connectors: [MODEL] },
});
const rank = (id = "rank", weights?: JsonValue): Node => ({
  id,
  type: "rank",
  config: weights === undefined ? {} : { weights },
});
const ready = (selected: JsonValue = "all"): Node => ({
  id: "ready",
  type: "readiness",
  config: { services: selected },
});

/** A chain of the nodes, each into the next. */
const doc = (nodes: Node[]) => ({
  nodes,
  edges: nodes.slice(1).map((n, i) => ({
    from: { node: nodes[i]?.id ?? "", port: "out" },
    to: { node: n.id, port: "in" },
  })),
});

async function create(nodes: Node[], edges = doc(nodes).edges): Promise<string> {
  const res = await send("POST", "/pipelines", {
    name: "Fit and readiness",
    doc: { nodes, edges },
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

const fitValue = (service: string, extra: Record<string, JsonValue>) => ({
  service,
  url: SITE,
  rationale: [{ text: "A team of 40", citations: [ref(team)] }],
  disqualifiers: [],
  ...extra,
});

/** Runs the pipeline on the company, answering each fit job with its node's value. */
async function run(
  pipelineId: string,
  answers: Record<string, JsonValue> = {},
  entity: EntityRef | null = company,
): Promise<string> {
  clock = new Date(clock.getTime() + 60_000);
  const now = clock;
  const started = await db.transaction((tx) =>
    startRun(tx, { pipelineId, entity, trigger: { kind: "click", userId } }, { now }),
  );
  if (!("runId" in started)) throw new Error("run not started");
  for (;;) {
    const jobs = (await (await api.claim(5)).json()) as {
      id: string;
      leaseToken: string;
      payload: { nodeId: string };
    }[];
    if (jobs.length === 0) break;
    for (const job of jobs) {
      const value = answers[job.payload.nodeId];
      if (value === undefined) throw new Error(`no answer for ${job.payload.nodeId}`);
      const done = await api.complete(job.id, job.leaseToken, {
        findings: [{ kind: "fit", value, source: { url: SITE }, seenAt: now.toISOString() }],
      });
      expect(done.status).toBe(204);
    }
  }
  return started.runId;
}

async function rows() {
  return db
    .select({
      serviceId: readiness.serviceId,
      score: readiness.score,
      disqualified: readiness.disqualified,
      runId: readiness.runId,
      nodeId: readiness.nodeId,
      detail: readiness.detail,
    })
    .from(readiness)
    .orderBy(asc(readiness.createdAt), asc(readiness.serviceId));
}

async function bySlug(): Promise<Record<string, Awaited<ReturnType<typeof rows>>[number]>> {
  const all = await rows();
  return Object.fromEntries(
    Object.entries(serviceIds).flatMap(([slug, id]) => {
      const row = all.filter((r) => r.serviceId === id).at(-1);
      return row ? [[slug, row]] : [];
    }),
  );
}

async function runState(runId: string) {
  const [row] = await db
    .select({ state: runs.state, reason: runs.reason })
    .from(runs)
    .where(eq(runs.id, runId));
  return row;
}

describe("the rank and readiness nodes", () => {
  test("a fit alone scores its service in a row with the fit copied, its refs resolved and the pipeline version; a service with neither a fit nor a rule hit gets no row", async () => {
    const pipelineId = await create([fit("audit"), rank(), ready()]);
    const value = fitValue("audit", {
      ratings: {
        t1: { evidence: "strong", citations: [ref(team)] },
        t2: { evidence: "strong", citations: [] },
      },
    });
    const runId = await run(pipelineId, { fit_audit: value });

    const scored = await bySlug();
    expect(Object.keys(scored)).toEqual(["audit"]);
    expect(scored.audit).toEqual({
      serviceId: serviceIds.audit ?? "",
      score: 50,
      disqualified: false,
      runId,
      nodeId: "ready",
      detail: {
        pipeline: { id: pipelineId, name: "Fit and readiness", version: 1 },
        weights: { fit: 0.8, rules: 0.2 },
        fitScore: 50,
        rulePoints: 0,
        hits: [],
        fit: value,
        citations: [{ ref: ref(team), evidenceId: team }],
        service: { targetSignals: ["Runs Kubernetes", "Hiring SREs"], disqualifiers: [] },
      },
    });
    const [rankNode] = await db
      .select({ outcome: runNodes.outcome })
      .from(runNodes)
      .where(eq(runNodes.nodeId, "rank"));
    expect(rankNode?.outcome).toMatchObject({
      weights: { fit: 0.8, rules: 0.2 },
      services: expect.arrayContaining([
        expect.objectContaining({ service: "audit", score: 50, fitScore: 50 }),
      ]),
    });
  });

  test("a row's rationale names a target signal by its text where the fit wrote its key", async () => {
    const pipelineId = await create([fit("audit"), rank(), ready()]);
    const value = fitValue("audit", {
      rationale: [
        {
          text: "It aligns with the target signal t2 and t1, not t9, on t3.micro and t1-class hosts",
          citations: [ref(team)],
        },
      ],
      ratings: {
        t1: { evidence: "strong", citations: [] },
        t2: { evidence: "none", citations: [] },
      },
    });
    await run(pipelineId, { fit_audit: value });

    const row = (await bySlug()).audit;
    expect((row?.detail as ReadinessDetail | undefined)?.fit?.rationale).toEqual([
      {
        text: 'It aligns with the target signal "Hiring SREs" and "Runs Kubernetes", not t9, on t3.micro and t1-class hosts',
        citations: [ref(team)],
      },
    ]);
  });

  test("a row keeps the target signals and disqualifiers it was judged on, standing for a future unfreeze: the readiness route and get_full label ratings from the row after the service's texts change", async () => {
    await db
      .update(services)
      .set({ disqualifiers: ["Government body"] })
      .where(eq(services.slug, "audit"));
    await db.insert(leads).values({ companyId: company.id, status: "new", statusAt: NOW });
    const pipelineId = await create([fit("audit"), rank(), ready()]);
    await run(pipelineId, {
      fit_audit: fitValue("audit", {
        ratings: {
          t1: { evidence: "strong", citations: [ref(team)] },
          t2: { evidence: "none", citations: [] },
        },
      }),
    });
    await db
      .update(services)
      .set({
        targetSignals: ["Hiring SREs", "Uses Terraform", "Runs Kubernetes"],
        disqualifiers: [],
      })
      .where(eq(services.slug, "audit"));

    const res = await send("GET", `/leads/${company.id}/readiness`);
    expect(res.status).toBe(200);
    const route = (await res.json()) as {
      services: { service: { slug: string }; detail: { service: unknown } }[];
    };
    expect(route.services.find((r) => r.service.slug === "audit")?.detail.service).toEqual({
      targetSignals: ["Runs Kubernetes", "Hiring SREs"],
      disqualifiers: ["Government body"],
    });

    const created = await createMcpToken(db, userId, "Claude Code", NOW);
    if (created === "name_taken") throw new Error("token name taken");
    const result = await callTool(anon, created.token, "get_full", {
      leadId: company.id,
      fields: ["fits"],
    });
    const body = result.body as {
      fits: { service: { slug: string }; ratings: { target: string; evidence: string }[] }[];
    };
    const audit = body.fits.find((f) => f.service.slug === "audit");
    expect(audit?.ratings.map((r) => [r.target, r.evidence])).toEqual([
      ["Runs Kubernetes", "strong"],
      ["Hiring SREs", "none"],
    ]);
  });

  test("a cited finding a person entered without a URL reads with a null url in the readiness route and get_full", async () => {
    await db.insert(leads).values({ companyId: company.id, status: "new", statusAt: NOW });
    const added = await send("POST", `/entities/company/${company.id}/evidence`, {
      kind: "fact.founded",
      value: { year: 1999 },
    });
    const { evidenceId } = (await added.json()) as { evidenceId: string };
    const pipelineId = await create([fit("audit"), rank(), ready()]);
    await run(pipelineId, {
      fit_audit: fitValue("audit", {
        rationale: [{ text: "Founded in 1999", citations: [ref(evidenceId)] }],
      }),
    });

    const res = await send("GET", `/leads/${company.id}/readiness`);
    const route = (await res.json()) as {
      services: { service: { slug: string }; evidence: { id: string; url: string | null }[] }[];
    };
    const cited = route.services.find((r) => r.service.slug === "audit")?.evidence;
    expect(cited?.find((e) => e.id === evidenceId)?.url).toBeNull();

    const created = await createMcpToken(db, userId, "Claude Code", NOW);
    if (created === "name_taken") throw new Error("token name taken");
    const result = await callTool(anon, created.token, "get_full", {
      leadId: company.id,
      fields: ["fits"],
    });
    const body = result.body as {
      fits: { service: { slug: string }; rationale: { sources: { url: string | null }[] }[] }[];
    };
    const audit = body.fits.find((f) => f.service.slug === "audit");
    expect(audit?.rationale[0]?.sources.map((s) => s.url)).toEqual([null]);
  });

  test("rule points alone score a service, capped at 100, from unbound rules and rules bound to it", async () => {
    const pipelineId = await create([
      points("a", 20),
      points("b", 30),
      points("c", 90, "advice"),
      rank(),
      ready(),
    ]);
    await run(pipelineId);

    const scored = await bySlug();
    expect(scored.audit).toMatchObject({
      score: 50,
      detail: { fitScore: null, rulePoints: 50 },
    });
    expect(scored.advice).toMatchObject({ score: 100, detail: { rulePoints: 100 } });
    expect(scored.advice?.detail.hits.map((h) => h.nodeId)).toEqual(["a", "b", "c"]);
    expect(scored.paused).toBeUndefined();
  });

  test("a readiness node with a service list writes rows only for those services", async () => {
    const pipelineId = await create([points("a", 40), rank(), ready(["advice"])]);
    await run(pipelineId);

    const scored = await bySlug();
    expect(Object.keys(scored)).toEqual(["advice"]);
    expect(scored.advice).toMatchObject({ score: 40 });
  });

  test("a service deactivated while its fit runs gets no row", async () => {
    const pipelineId = await create([fit("advice"), fit("audit"), rank(), ready()]);
    clock = new Date(clock.getTime() + 60_000);
    const started = await db.transaction((tx) =>
      startRun(
        tx,
        { pipelineId, entity: company, trigger: { kind: "click", userId } },
        { now: clock },
      ),
    );
    if (!("runId" in started)) throw new Error("run not started");
    const answered: string[] = [];
    for (;;) {
      const jobs = (await (await api.claim(5)).json()) as {
        id: string;
        leaseToken: string;
        payload: { nodeId: string };
      }[];
      if (jobs.length === 0) break;
      for (const job of jobs) {
        const service = job.payload.nodeId.replace("fit_", "");
        if (service === "advice") {
          await db.update(services).set({ active: false }).where(eq(services.slug, "advice"));
        }
        const value = fitValue(service, { score: 60 });
        const done = await api.complete(job.id, job.leaseToken, {
          findings: [{ kind: "fit", value, source: { url: SITE }, seenAt: clock.toISOString() }],
        });
        expect(done.status).toBe(204);
        answered.push(service);
      }
    }

    expect(answered).toEqual(["advice", "audit"]);
    expect(await runState(started.runId)).toMatchObject({ state: "done" });
    expect(Object.keys(await bySlug())).toEqual(["audit"]);
  });

  test("a fit and rule points give their weighted mean", async () => {
    const pipelineId = await create([points("a", 100), fit("advice"), rank(), ready()]);
    await run(pipelineId, { fit_advice: fitValue("advice", { score: 50 }) });

    expect((await bySlug()).advice).toMatchObject({
      score: 60,
      detail: { fitScore: 50, rulePoints: 100 },
    });
  });

  test("a fit with fewer than 100 rule points: a matched rule raises the score over an unmatched one, and a service with neither a fit nor a match gets no row", async () => {
    const unmatched = points("a", 10, undefined, "false");
    const missed = await create([unmatched, fit("advice"), rank(), ready()]);
    await run(missed, { fit_advice: fitValue("advice", { score: 90 }) });
    const scored = await bySlug();
    expect(scored.advice).toMatchObject({
      score: 72,
      detail: { fitScore: 90, rulePoints: 0, hits: [] },
    });
    expect(scored.audit).toBeUndefined();

    const matched = await create([points("a", 10), fit("advice"), rank(), ready()]);
    await run(matched, { fit_advice: fitValue("advice", { score: 90 }) });
    expect((await bySlug()).advice).toMatchObject({
      score: 74,
      detail: { fitScore: 90, rulePoints: 10 },
    });
  });

  test("a points rule bound to another service leaves a fit's score alone", async () => {
    const pipelineId = await create([points("a", 10, "audit"), fit("advice"), rank(), ready()]);
    await run(pipelineId, { fit_advice: fitValue("advice", { score: 90 }) });

    const scored = await bySlug();
    expect(scored.advice).toMatchObject({ score: 90, detail: { rulePoints: 0 } });
    expect(scored.audit).toMatchObject({ score: 10, detail: { fitScore: null, rulePoints: 10 } });
  });

  test("a disqualifying rule or a fit's disqualifier scores 0 and marks the row disqualified", async () => {
    const pipelineId = await create([
      disqualify("gov", "advice"),
      fit("advice"),
      fit("audit"),
      rank(),
      ready(),
    ]);
    const strong = { evidence: "strong", citations: [ref(team)] };
    await run(pipelineId, {
      fit_audit: fitValue("audit", {
        ratings: { t1: strong, t2: strong },
        disqualifiers: [{ text: "Public body", citations: [ref(team)] }],
      }),
    });

    const scored = await bySlug();
    expect(scored.advice).toMatchObject({
      score: 0,
      disqualified: true,
      detail: { fitScore: null, hits: [{ nodeId: "gov", effect: { kind: "disqualify" } }] },
    });
    expect(scored.audit).toMatchObject({ score: 0, disqualified: true, detail: { fitScore: 100 } });
  });

  test("a weight of 0 leaves its part out: a fit alone under fit 0 scores 0, rules at 0 leave the fit alone", async () => {
    const noFit = await create([fit("advice"), rank("rank", { fit: 0, rules: 1 }), ready()]);
    await run(noFit, { fit_advice: fitValue("advice", { score: 70 }) });
    expect((await bySlug()).advice).toMatchObject({ score: 0, detail: { fitScore: 70 } });

    const noRules = await create([
      points("a", 100),
      fit("advice"),
      rank("rank", { fit: 1, rules: 0 }),
      ready(),
    ]);
    await run(noRules, { fit_advice: fitValue("advice", { score: 70 }) });
    expect((await bySlug()).advice).toMatchObject({
      score: 70,
      detail: { fitScore: 70, rulePoints: 100 },
    });
  });

  test("two fits for one service seen at once: the one with the greater evidence id wins", async () => {
    const pipelineId = await create([
      { ...fit("advice"), id: "fit_a" },
      { ...fit("advice"), id: "fit_b" },
      rank(),
      ready(),
    ]);
    for (let i = 0; i < 6; i++) {
      clock = NOW;
      const runId = await run(pipelineId, {
        fit_a: fitValue("advice", { score: 20 }),
        fit_b: fitValue("advice", { score: 90 }),
      });
      const fits = await db
        .select({ id: evidence.id, value: evidence.value })
        .from(evidence)
        .where(and(eq(evidence.runId, runId), eq(evidence.kind, "fit")));
      const winner = fits.reduce((a, b) => (a.id > b.id ? a : b));
      const [row] = await db
        .select({ detail: readiness.detail })
        .from(readiness)
        .where(eq(readiness.runId, runId));
      expect(row?.detail.fit).toEqual(winner.value as never);
    }
  });

  test("a rank that was skipped is ignored, and with no rank run no row is written", async () => {
    const off: Node = { id: "off", type: "branch", config: { condition: "false" } };
    const edge = (from: string, to: string, port = "out") => ({
      from: { node: from, port },
      to: { node: to, port: "in" },
    });
    const skippedRank = [edge("a", "off"), edge("off", "r1", "true"), edge("r1", "ready")];
    const scoring = await create(
      [points("a", 30), off, rank("r1"), rank("r2"), ready()],
      [...skippedRank, edge("a", "r2"), edge("r2", "ready")],
    );
    const scored = await run(scoring);
    expect(await runState(scored)).toMatchObject({ state: "done" });
    expect((await bySlug()).advice).toMatchObject({ score: 30, runId: scored });

    const unranked = await create(
      [points("a", 30), off, rank("r1"), ready()],
      [...skippedRank, edge("a", "ready")],
    );
    const before = await rows();
    const unscored = await run(unranked);
    expect(await runState(unscored)).toMatchObject({ state: "done" });
    expect(await rows()).toEqual(before);
  });

  test("flagging a finding a fit cited leaves the row as it was", async () => {
    const pipelineId = await create([fit("advice"), rank(), ready()]);
    await run(pipelineId, { fit_advice: fitValue("advice", { score: 60 }) });
    const before = await rows();

    expect((await send("PUT", `/evidence/${team}/flag`)).status).toBe(204);

    expect(await rows()).toEqual(before);
    const advice = before.find((r) => r.serviceId === serviceIds.advice);
    expect(advice?.detail.citations).toEqual([{ ref: ref(team), evidenceId: team }]);
  });

  test("a second run adds rows and the latest per service wins; the lead and its card are touched", async () => {
    const pipelineId = await create([fit("advice"), rank(), ready(["advice"])]);
    await run(pipelineId, { fit_advice: fitValue("advice", { score: 20 }) });
    refresh = captureRefresh();
    const second = await run(pipelineId, { fit_advice: fitValue("advice", { score: 90 }) });

    expect((await rows()).map((r) => r.score)).toEqual([20, 90]);
    const latest = await latestReadiness(db, [company.id]);
    expect(latest.map((r) => ({ slug: r.service.slug, score: r.score, runId: r.runId }))).toEqual([
      { slug: "advice", score: 90, runId: second },
    ]);
    const subjects = refresh.messages.map((m) => m.subject);
    expect(subjects).toContain(`refresh.card.${company.id}`);
    expect(subjects).toContain(`refresh.lead.${company.id}`);
  });

  test("editing the pipeline or deactivating a service changes no row; the latest read leaves the inactive service out", async () => {
    const pipelineId = await create([points("a", 40), rank(), ready()]);
    await run(pipelineId);
    const before = await rows();

    const res = await send("PUT", `/pipelines/${pipelineId}`, {
      name: "Renamed",
      doc: doc([points("a", 10), rank(), ready()]),
    });
    expect(res.status).toBe(200);
    await db.update(services).set({ active: false }).where(eq(services.slug, "advice"));

    expect(await rows()).toEqual(before);
    const latest = await latestReadiness(db, [company.id]);
    expect(latest.map((r) => r.service.slug)).toEqual(["audit"]);
  });

  test("two ranks scoring one service fail the readiness node", async () => {
    const pipelineId = await create([points("a", 10), rank("r1"), rank("r2"), ready()]);
    const runId = await run(pipelineId);

    expect(await runState(runId)).toMatchObject({ state: "stopped" });
    expect((await runState(runId))?.reason).toStartWith("ready: ");
    expect(await rows()).toEqual([]);
  });

  test("a run without a company fails the readiness node", async () => {
    const pipelineId = await create([rank(), ready()]);
    const runId = await run(pipelineId, {}, null);

    expect((await runState(runId))?.reason).toStartWith("ready: ");
    expect(await rows()).toEqual([]);
  });

  test("a save refuses weights that are both 0 and an empty service list", async () => {
    const res = await send("POST", "/pipelines", {
      name: "x",
      doc: doc([rank("rank", { fit: 0, rules: 0 }), ready([])]),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { issues: { path: (string | number)[] }[] };
    expect(body.issues.map((i) => i.path.join("."))).toEqual([
      "doc.nodes.0.config.weights",
      "doc.nodes.1.config.services",
    ]);
  });
});
