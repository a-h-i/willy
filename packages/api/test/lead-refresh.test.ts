import { beforeEach, describe, expect, test } from "bun:test";
import {
  RankingWeightsSchema,
  type Rule,
  type Service,
  type Signal,
  signalKey,
} from "@willy/shared";
import { eq, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import {
  companies,
  companySources,
  leads,
  services,
  signalFirstSeen,
  signals,
  sources,
} from "../src/db/schema";
import { issueRecorder } from "../src/issues/record";
import { complete, enqueue } from "../src/jobs/queue";
import { setFlag } from "../src/leads/actions";
import { sweepLeadRanks } from "../src/leads/rank-sweep";
import { getLead } from "../src/leads/read";
import { refreshLead } from "../src/leads/refresh";
import { sweepSettledFits } from "../src/qualify/sweep";
import { evaluateCompany } from "../src/rules/evaluate";
import { createWorkerToken } from "../src/workers/tokens";
import { factsDone } from "./facts-done";
import {
  ACTIVATED_AT,
  applierOf,
  captureLogs,
  captureRefresh,
  claimFor,
  drainReevaluations,
  insertFit,
  serviceStamp,
  testApp,
  workerApi,
} from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let db: Db;
const t = new Date("2026-12-01T10:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
let clock = t;
let readClock = () => clock;

const MX_GOOGLE: Rule = {
  id: "mx-google",
  label: "Uses Google mail",
  kind: "signal",
  filter: 's.type == "mx_provider" && s.value.provider == "Google"',
  test: { op: "exists" },
  effect: { points: 30 },
};
const HIRING: Rule = {
  id: "hiring",
  label: "Hiring",
  kind: "signal",
  filter: 's.type == "job_post"',
  test: { op: "exists" },
  effect: { points: 30 },
};

const MAIL: Service = {
  slug: "mail",
  name: "Mail",
  pitch: "",
  priceNotes: "",
  targetSignals: [],
  disqualifiers: [],
  priorityWeight: 1,
  active: true,
  rules: [MX_GOOGLE],
  llmThreshold: 25,
};

const MX: Signal = {
  step: "dns",
  type: "mx_provider",
  value: { provider: "Google" },
  url: "https://loman.example",
  strength: "medium",
  evidence: "MX 1 aspmx.l.google.example",
  observedAt: new Date(t.getTime() - 5 * DAY).toISOString(),
};
const JOB: Signal = {
  step: "jobs",
  type: "job_post",
  value: { board: "lever", title: "Salesman", keywords: [] },
  url: "https://loman.example/jobs",
  strength: "medium",
  observedAt: new Date(t.getTime() - 5 * DAY).toISOString(),
};
const MX_KEY = signalKey(MX);

async function createService(input: Service = MAIL) {
  const [row] = await db
    .insert(services)
    .values({ ...input, activatedAt: ACTIVATED_AT })
    .returning({ id: services.id });
  if (!row) throw new Error("service not created");
  return row.id;
}

/** A company with the given signals, evaluated against the services at `t`. */
async function company(domain: string, list: Signal[] = [MX]) {
  const [row] = await db
    .insert(companies)
    .values({ domain, name: domain, lastEnrichedAt: new Date(t.getTime() - 2 * HOUR) })
    .returning();
  if (!row) throw new Error("company not created");
  await factsDone(db, row.id, t);
  const rows = list.map((s) => ({
    companyId: row.id,
    step: s.step,
    type: s.type,
    value: s.value,
    url: s.url,
    strength: s.strength,
    evidence: s.evidence ?? null,
    observedAt: new Date(s.observedAt),
    key: signalKey(s),
  }));
  await db.insert(signals).values(rows);
  await db
    .insert(signalFirstSeen)
    .values(rows.map((r) => ({ companyId: row.id, key: r.key, firstSeenAt: r.observedAt })));
  await db.transaction((tx) => evaluateCompany(tx, row.id, t));
  return row.id;
}

/** Stores a current fit of score 80 citing the given keys and refreshes the lead at `now`. */
async function fitted(companyId: string, serviceId: string, keys: string[] = [MX_KEY], now = t) {
  await insertFit(db, {
    companyId,
    serviceId,
    score: 80,
    rationale: [
      { text: "Mail runs on Google.", citationKeys: keys },
      { text: "A second claim.", citationKeys: [] },
    ],
    disqualifiers: [],
    citations: [],
    ruleScore: 30,
    provider: "ollama",
    model: "qwen3:32b",
    fragments: [],
    promptVersion: "qualify-v2",
    createdAt: now,
  });
  await db.transaction((tx) => refreshLead(tx, companyId, now));
}

async function leadOf(companyId: string) {
  const [row] = await db.select().from(leads).where(eq(leads.companyId, companyId));
  if (!row) throw new Error("lead missing");
  return row;
}

/** A source of the given kind and weight. */
async function createSource(name: string, weight: number, kind: "yc" | "list" = "yc") {
  const [row] = await db
    .insert(sources)
    .values({
      kind,
      name,
      config: {},
      filters: {
        maxTeamSize: null,
        regionsInclude: [],
        regionsExclude: [],
        maxAgeDays: null,
        excludeStatuses: [],
      },
      weight,
    })
    .returning({ id: sources.id });
  if (!row) throw new Error("source not created");
  return row.id;
}

async function link(companyId: string, sourceId: string) {
  await db.insert(companySources).values({
    companyId,
    sourceId,
    facts: {},
    sourceUrl: "https://list.example/loman",
    seenAt: t,
  });
}

const send = (method: "PUT" | "PATCH", path: string, body: unknown) =>
  app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const put = (path: string, body: unknown) => send("PUT", path, body);

beforeEach(async () => {
  clock = t;
  readClock = () => clock;
  ({ app, db } = await testApp({ now: () => readClock() }));
});

describe("refreshLead", () => {
  test("refreshing stores score, top service, breakdown and why of a qualifying fit", async () => {
    const serviceId = await createService();
    const loman = await company("loman.example");
    await fitted(loman, serviceId);

    const lead = await leadOf(loman);
    expect(lead.score).toBe(80);
    expect(lead.topServiceId).toBe(serviceId);
    expect(lead.breakdown.map((f) => [f.name, f.value])).toEqual([
      ["fit", 80],
      ["priority", 1],
      ["source", 1],
      ["freshness", 1],
      ["region", 1],
      ["team_size", 1],
    ]);
    expect(lead.why).toEqual({
      text: "Mail runs on Google.",
      uncited: false,
      label: "s1",
      key: MX_KEY,
    });
    expect(lead.rankedAt).toEqual(t);
  });

  test("a lead with no ranking fit stores a null score and an empty breakdown", async () => {
    await createService();
    const loman = await company("loman.example");

    const lead = await leadOf(loman);
    expect(lead.score).toBeNull();
    expect(lead.topServiceId).toBeNull();
    expect(lead.breakdown).toEqual([]);
    expect(lead.why).toBeNull();
    expect(lead.rankedAt).toEqual(t);
  });

  test("a stored fit refreshes the lead after the pass", async () => {
    const serviceId = await createService();
    const loman = await company("loman.example");
    await sweepSettledFits(db, t);
    const { token } = await createWorkerToken(db, "w1");
    const api = workerApi(app, token, {
      capabilities: ["llm:ollama:qwen3:32b", "job:qualify_fit"],
    });
    const [job] = (await (await api.claim()).json()) as { id: string; leaseToken: string }[];
    if (!job) throw new Error("fit job not claimed");
    clock = new Date(t.getTime() + 60_000);

    const res = await api.complete(job.id, job.leaseToken, {
      output: {
        rationale: [{ text: "Mail runs on Google.", citations: ["s1"] }],
        disqualifiers: [],
        score: 72,
      },
    });

    expect(res.status).toBe(204);
    await drainReevaluations(db, clock);
    const lead = await leadOf(loman);
    expect(lead.score).toBe(72);
    expect(lead.topServiceId).toBe(serviceId);
    expect(lead.why).toMatchObject({ label: "s1", key: MX_KEY });
    expect(lead.rankedAt).toEqual(clock);
  });

  test("flagging the only cited signal drops the stored score to 0 at once", async () => {
    const serviceId = await createService({ ...MAIL, rules: [HIRING] });
    const loman = await company("loman.example", [MX, JOB]);
    await fitted(loman, serviceId);
    expect((await leadOf(loman)).score).toBe(80);

    await setFlag(db, loman, MX_KEY, true, t);

    const lead = await leadOf(loman);
    expect(lead.score).toBe(0);
    expect(lead.topServiceId).toBe(serviceId);
  });
});

describe("sweepLeadRanks", () => {
  test("the rank sweep refreshes leads never ranked, and one failing company does not stop the others", async () => {
    const [broken, loman] = await db
      .insert(companies)
      .values([
        { domain: "aa-broken.example", name: "Broken" },
        { domain: "loman.example", name: "Loman" },
      ])
      .returning({ id: companies.id });
    if (!broken || !loman) throw new Error("companies not created");
    await db.insert(leads).values([
      { companyId: broken.id, statusAt: t },
      { companyId: loman.id, statusAt: t },
    ]);
    await db.execute(sql`
      CREATE FUNCTION fail_for_broken() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.company_id = ${sql.raw(`'${broken.id}'`)}::uuid THEN RAISE EXCEPTION 'broken company'; END IF;
        RETURN NEW;
      END $$
    `);
    await db.execute(sql`
      CREATE TRIGGER fail_for_broken BEFORE INSERT OR UPDATE ON leads
      FOR EACH ROW EXECUTE FUNCTION fail_for_broken()
    `);
    const logs = captureLogs();
    let refreshed: number;
    try {
      refreshed = await sweepLeadRanks(db, t, issueRecorder(db, logs.logger));
    } finally {
      await db.execute(sql`DROP TRIGGER fail_for_broken ON leads`);
      await db.execute(sql`DROP FUNCTION fail_for_broken()`);
    }

    expect(refreshed).toBe(1);
    expect(logs.records()).toMatchObject([{ level: 50, domain: "aa-broken.example" }]);
    expect((await leadOf(broken.id)).rankedAt).toBeNull();
    expect((await leadOf(loman.id)).rankedAt).toEqual(t);
  });

  test("a re-rank that changes nothing publishes nothing but still stamps the rank time", async () => {
    const serviceId = await createService();
    const loman = await company("loman.example");
    await fitted(loman, serviceId);
    const later = new Date(t.getTime() + 30_000);
    await db.update(leads).set({ rankedAt: null }).where(eq(leads.companyId, loman));

    const refresh = captureRefresh();
    try {
      expect(await sweepLeadRanks(db, later)).toBe(1);
      expect(refresh.messages).toEqual([]);
    } finally {
      refresh.restore();
    }
    expect((await leadOf(loman)).rankedAt).toEqual(later);
  });

  test("a re-rank that changes only the verdict publishes the lead and card", async () => {
    const serviceId = await createService();
    const loman = await company("loman.example");
    await fitted(loman, serviceId);
    expect((await leadOf(loman)).status).toBe("ready");

    clock = new Date(t.getTime() + 60_000);
    const defaults = RankingWeightsSchema.parse({});
    expect((await put("/settings/ranking", { ...defaults, qualifyCutoff: 95 })).status).toBe(200);

    const refresh = captureRefresh();
    try {
      expect(await sweepLeadRanks(db, new Date(t.getTime() + 120_000))).toBe(1);
      const subjects = refresh.messages.map((m) => m.subject);
      expect(subjects).toContain(`refresh.lead.${loman}`);
      expect(subjects).toContain(`refresh.card.${loman}`);
    } finally {
      refresh.restore();
    }
    expect((await leadOf(loman)).status).toBe("new");
  });

  test("saving ranking weights makes the next sweep refresh every lead", async () => {
    const serviceId = await createService();
    const loman = await company("loman.example");
    await fitted(loman, serviceId);
    expect(await sweepLeadRanks(db, new Date(t.getTime() + 30_000))).toBe(0);

    clock = new Date(t.getTime() + 60_000);
    const defaults = RankingWeightsSchema.parse({});
    const res = await put("/settings/ranking", {
      ...defaults,
      regions: { ...defaults.regions, unknown: 0.5 },
    });
    expect(res.status).toBe(200);

    expect(await sweepLeadRanks(db, new Date(t.getTime() + 120_000))).toBe(1);
    expect((await leadOf(loman)).score).toBe(40);
  });

  test("editing a service makes the next sweep refresh every lead", async () => {
    const serviceId = await createService();
    const loman = await company("loman.example");
    await fitted(loman, serviceId);

    clock = new Date(t.getTime() + 60_000);
    const basedOn = await serviceStamp(db, "mail");
    const res = await send("PATCH", "/services/mail", { priorityWeight: 0.5, basedOn });
    expect(res.status).toBe(200);

    expect(await sweepLeadRanks(db, new Date(t.getTime() + 120_000))).toBe(1);
    expect((await leadOf(loman)).score).toBe(40);
  });

  test("a scored lead ranked 25 h ago is refreshed, one ranked 23 h ago is not", async () => {
    const serviceId = await createService();
    const stale = await company("biff.example");
    const fresh = await company("happy.example");
    await fitted(stale, serviceId, [MX_KEY], new Date(t.getTime() - 25 * HOUR));
    await fitted(fresh, serviceId, [MX_KEY], new Date(t.getTime() - 23 * HOUR));

    expect(await sweepLeadRanks(db, t)).toBe(1);
    expect((await leadOf(stale)).rankedAt).toEqual(t);
    expect((await leadOf(fresh)).rankedAt).toEqual(new Date(t.getTime() - 23 * HOUR));
  });
});

describe("rank inputs that change outside a rule evaluation", () => {
  test("the stored rank matches the lead page's rank", async () => {
    const serviceId = await createService({ ...MAIL, priorityWeight: 0.9 });
    const loman = await company("loman.example");
    await link(loman, await createSource("Salesmen list", 0.75));
    await fitted(loman, serviceId);

    const stored = await leadOf(loman);
    const shown = await getLead(db, loman, t);
    expect(stored.score).not.toBeNull();
    expect(stored.score).toBe(shown?.score ?? null);
    expect(stored.breakdown).toEqual(shown?.breakdown ?? []);
  });

  test("a company newly listed by a heavier source is refreshed by its next re-evaluation", async () => {
    const serviceId = await createService();
    const loman = await company("loman.example");
    await link(loman, await createSource("Light list", 0.5));
    await fitted(loman, serviceId);
    expect((await leadOf(loman)).score).toBe(40);
    const heavy = await createSource("Heavy list", 1);
    await enqueue(db, "source_run", { sourceId: heavy, kind: "yc", config: {} }, { now: t });
    const { id: workerId } = await createWorkerToken(db, "w1");
    const [job] = await claimFor(db, workerId, ["net", "job:source_run"], 1, 60, { now: t });
    if (!job) throw new Error("source run not claimed");
    const candidate = {
      name: "Loman",
      url: null,
      domain: "loman.example",
      sourceUrl: "https://list.example/loman",
      facts: {},
    };

    const at = new Date(t.getTime() + 30_000);
    const outcome = await complete(
      db,
      job.id,
      job.leaseToken,
      { candidates: [candidate] },
      applierOf("source_run"),
      { now: at },
    );

    expect(outcome).toBe("ok");
    expect((await leadOf(loman)).score).toBe(40);
    await drainReevaluations(db, at);
    const lead = await leadOf(loman);
    expect(lead.score).toBe(80);
    expect(lead.rankedAt).toEqual(at);
  });

  test("deleting a source makes the next sweep refresh every lead", async () => {
    const serviceId = await createService();
    const loman = await company("loman.example");
    const light = await createSource("Light list", 0.5, "list");
    await link(loman, light);
    await fitted(loman, serviceId);

    clock = new Date(t.getTime() + 60_000);
    const res = await app.request(`/sources/${light}`, { method: "DELETE" });
    expect(res.status).toBe(204);

    expect(await sweepLeadRanks(db, new Date(t.getTime() + 120_000))).toBe(1);
    expect((await leadOf(loman)).score).toBe(80);
  });

  test("a lead ranked while a source update commits is refreshed by the next sweep", async () => {
    const serviceId = await createService();
    const loman = await company("loman.example");
    const light = await createSource("Light list", 0.5);
    await link(loman, light);
    await fitted(loman, serviceId);
    await db
      .update(leads)
      .set({ rankedAt: new Date(t.getTime() + 90_000) })
      .where(eq(leads.companyId, loman));
    const readings = [60_000, 120_000];
    let reads = 0;
    readClock = () => new Date(t.getTime() + (readings[Math.min(reads++, 1)] ?? 0));

    const res = await put(`/sources/${light}`, { weight: 1 });
    expect(res.status).toBe(200);

    expect(await sweepLeadRanks(db, new Date(t.getTime() + 180_000))).toBe(1);
    expect((await leadOf(loman)).score).toBe(80);
  });
});
