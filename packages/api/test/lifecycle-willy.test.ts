import { beforeEach, describe, expect, test } from "bun:test";
import type { LeadDetail, Rule, Service, Signal } from "@willy/shared";
import { signalKey } from "@willy/shared";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import {
  companies,
  fits,
  leads,
  leadTransitionServices,
  leadTransitions,
  services,
  signalFirstSeen,
  signals,
  sources,
} from "../src/db/schema";
import { complete, enqueue } from "../src/jobs/queue";
import { refreshLead } from "../src/leads/refresh";
import { evaluateCompany } from "../src/rules/evaluate";
import { createWorkerToken } from "../src/workers/tokens";
import { ACTIVATED_AT, applierOf, claimFor, insertFit, testApp } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let db: Db;
const t = new Date("2026-12-01T10:00:00.250Z");
const HOUR = 3_600_000;
const later = new Date(t.getTime() + HOUR);

const MX_GOOGLE: Rule = {
  id: "mx-google",
  label: "Uses Google mail",
  kind: "signal",
  filter: 's.type == "mx_provider" && s.value.provider == "Google"',
  test: { op: "exists" },
  effect: { points: 30 },
};

const MAIL: Service = {
  slug: "mail",
  name: "Mail review",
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
  observedAt: new Date(t.getTime() - 24 * HOUR).toISOString(),
};
const MX_KEY = signalKey(MX);

async function createService() {
  const [row] = await db
    .insert(services)
    .values({ ...MAIL, activatedAt: ACTIVATED_AT })
    .returning({ id: services.id });
  if (!row) throw new Error("service not created");
  return row.id;
}

/** A company inserted directly, with a Google mail signal and no lead. */
async function bareCompany(domain: string) {
  const [row] = await db.insert(companies).values({ domain, name: domain }).returning();
  if (!row) throw new Error("company not created");
  const key = signalKey(MX);
  await db.insert(signals).values({
    companyId: row.id,
    step: MX.step,
    type: MX.type,
    value: MX.value,
    url: MX.url,
    strength: MX.strength,
    evidence: MX.evidence ?? null,
    observedAt: new Date(MX.observedAt),
    key,
  });
  await db
    .insert(signalFirstSeen)
    .values({ companyId: row.id, key, firstSeenAt: new Date(MX.observedAt) });
  return row.id;
}

/** A company whose rules were evaluated at `t`. */
async function company(domain: string) {
  const id = await bareCompany(domain);
  await db.transaction((tx) => evaluateCompany(tx, id, t, "signals"));
  return id;
}

/** Replaces the company's current fit with one of the given score and refreshes the lead at `now`. */
async function fitted(
  companyId: string,
  serviceId: string,
  score: number,
  now: Date,
  disqualifiers: { text: string; citationKeys: string[] }[] = [],
) {
  await db
    .update(fits)
    .set({ supersededAt: now })
    .where(and(eq(fits.companyId, companyId), isNull(fits.supersededAt)));
  await insertFit(db, {
    companyId,
    serviceId,
    score,
    rationale: [{ text: "Mail runs on Google.", citationKeys: [MX_KEY] }],
    disqualifiers,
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

function historyOf(companyId: string) {
  return db
    .select()
    .from(leadTransitions)
    .where(eq(leadTransitions.companyId, companyId))
    .orderBy(asc(leadTransitions.at), sql`${leadTransitions.fromStatus} IS NOT NULL`);
}

/** A user's move of the lead through the API. */
async function userMove(companyId: string, to: string) {
  const res = await app.request(`/leads/${companyId}/transitions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ to }),
  });
  expect(res.status).toBe(201);
}

const moves = async (companyId: string) =>
  (await historyOf(companyId)).map((h) => [h.fromStatus, h.toStatus, h.actor, h.verdict]);

beforeEach(async () => {
  ({ app, db } = await testApp({ now: () => later }));
});

describe("willy's lead status", () => {
  test("a company created by a source run has a lead in new with one history row by willy", async () => {
    const [source] = await db
      .insert(sources)
      .values({
        kind: "yc",
        name: "yc",
        config: {},
        filters: {
          maxTeamSize: null,
          regionsInclude: [],
          regionsExclude: [],
          maxAgeDays: null,
          excludeStatuses: [],
        },
      })
      .returning({ id: sources.id });
    if (!source) throw new Error("source not created");
    const worker = await createWorkerToken(db, "w1");
    await enqueue(db, "source_run", { sourceId: source.id, kind: "yc", config: {} }, { now: t });
    const [job] = await claimFor(db, worker.id, ["net", "job:source_run"], 1, 60, { now: t });
    if (!job) throw new Error("run not claimed");
    const candidates = [
      {
        name: "Wagner Company",
        url: null,
        domain: "wagner.example",
        sourceUrl: "https://list.example/wagner",
        facts: {},
      },
    ];
    await complete(db, job.id, job.leaseToken, { candidates }, applierOf("source_run"), { now: t });

    const [created] = await db.select().from(companies);
    if (!created) throw new Error("company not created");
    expect(await leadOf(created.id)).toEqual(
      expect.objectContaining({
        status: "new",
        statusReason: null,
        statusAt: t,
        userActedAt: null,
      }),
    );
    const history = await historyOf(created.id);
    expect(history).toHaveLength(1);
    expect(history[0]).toEqual(
      expect.objectContaining({
        fromStatus: null,
        toStatus: "new",
        actor: "willy",
        reason: null,
        verdict: null,
        at: t,
      }),
    );
  });

  test("a company evaluated before it had a lead gets its lead and first history row once", async () => {
    await createService();
    const loman = await bareCompany("loman.example");

    await db.transaction((tx) => evaluateCompany(tx, loman, t, "signals"));
    await db.transaction((tx) => evaluateCompany(tx, loman, later, "signals"));

    expect(await leadOf(loman)).toEqual(expect.objectContaining({ status: "new", statusAt: t }));
    expect(await moves(loman)).toEqual([[null, "new", "willy", null]]);
    expect((await historyOf(loman))[0]?.at).toEqual(t);
  });

  test("a qualifying fit moves the lead to ready and records the top service by name", async () => {
    const serviceId = await createService();
    const loman = await company("loman.example");

    await fitted(loman, serviceId, 80, later);

    expect(await leadOf(loman)).toEqual(
      expect.objectContaining({
        status: "ready",
        statusReason: null,
        statusAt: later,
      }),
    );
    const history = await historyOf(loman);
    expect(history.map((h) => [h.fromStatus, h.toStatus, h.actor, h.verdict])).toEqual([
      [null, "new", "willy", null],
      ["new", "ready", "willy", null],
    ]);
    expect(history[1]?.at).toEqual(later);
    await db.update(services).set({ name: "Renamed" }).where(eq(services.id, serviceId));
    expect(await db.select().from(leadTransitionServices)).toEqual([
      { transitionId: history[1]?.id as string, serviceId, serviceName: "Mail review" },
    ]);
  });

  test("a refit below the cutoff moves a ready lead back to new with the verdict below_cutoff", async () => {
    const serviceId = await createService();
    const loman = await company("loman.example");
    await fitted(loman, serviceId, 80, t);

    await fitted(loman, serviceId, 40, later);

    expect(await leadOf(loman)).toEqual(
      expect.objectContaining({
        status: "new",
        statusReason: "below_cutoff",
        statusAt: later,
      }),
    );
    expect(await moves(loman)).toEqual([
      [null, "new", "willy", null],
      ["new", "ready", "willy", null],
      ["ready", "new", "willy", "below_cutoff"],
    ]);
    expect(await db.select().from(leadTransitionServices)).toHaveLength(1);
  });

  test("a verdict change on new writes no history row", async () => {
    const serviceId = await createService();
    const loman = await company("loman.example");
    expect(await leadOf(loman)).toEqual(
      expect.objectContaining({ status: "new", statusReason: null, statusAt: t }),
    );

    await fitted(loman, serviceId, 40, later);

    expect(await leadOf(loman)).toEqual(
      expect.objectContaining({
        status: "new",
        statusReason: "below_cutoff",
        statusAt: later,
      }),
    );
    expect(await moves(loman)).toEqual([[null, "new", "willy", null]]);
  });

  test("a refresh that changes neither status nor verdict leaves status_at alone", async () => {
    const serviceId = await createService();
    const loman = await company("loman.example");
    await fitted(loman, serviceId, 80, t);

    await db.transaction((tx) => refreshLead(tx, loman, later));

    expect(await leadOf(loman)).toEqual(
      expect.objectContaining({ status: "ready", statusAt: t, rankedAt: later }),
    );
    expect(await historyOf(loman)).toHaveLength(2);
  });

  test("each lead reads with its stored state and verdict", async () => {
    const serviceId = await createService();
    const loman = await company("loman.example");
    await fitted(loman, serviceId, 80, later);
    const wagner = await company("wagner.example");
    await fitted(wagner, serviceId, 90, later);
    await app.request(`/leads/${wagner}/transitions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ to: "disqualified" }),
    });
    const low = await company("low.example");
    await fitted(low, serviceId, 40, later);

    const read = async (id: string) => {
      const res = await app.request(`/leads/${id}`);
      const lead = (await res.json()) as LeadDetail;
      return [lead.company.domain, lead.status, lead.statusReason];
    };
    expect([await read(loman), await read(low), await read(wagner)]).toEqual([
      ["loman.example", "ready", null],
      ["low.example", "new", "below_cutoff"],
      ["wagner.example", "disqualified", null],
    ]);
    const detail = await app.request(`/leads/${loman}`);
    expect(await detail.json()).toMatchObject({ status: "ready", statusReason: null });
  });
});

describe("willy's moves of a lead a user moved", () => {
  test("a hand-moved ready prospect whose refit falls below the cutoff goes back to new, with a willy transition", async () => {
    const serviceId = await createService();
    const loman = await company("loman.example");
    await userMove(loman, "ready");
    const refit = new Date(later.getTime() + HOUR);

    await fitted(loman, serviceId, 40, refit);

    expect(await leadOf(loman)).toEqual(
      expect.objectContaining({
        status: "new",
        statusReason: "below_cutoff",
        statusAt: refit,
        userActedAt: later,
      }),
    );
    expect(await moves(loman)).toEqual([
      [null, "new", "willy", null],
      ["new", "ready", "user", null],
      ["ready", "new", "willy", "below_cutoff"],
    ]);
  });

  test("a hand-moved new prospect whose refit reaches the cutoff becomes ready", async () => {
    const serviceId = await createService();
    const loman = await company("loman.example");
    await userMove(loman, "ready");
    await fitted(loman, serviceId, 40, new Date(later.getTime() + HOUR));
    expect(await leadOf(loman)).toEqual(
      expect.objectContaining({ status: "new", userActedAt: later }),
    );

    await fitted(loman, serviceId, 85, new Date(later.getTime() + 2 * HOUR));

    expect(await leadOf(loman)).toMatchObject({ status: "ready", statusReason: null });
    expect(await moves(loman)).toEqual([
      [null, "new", "willy", null],
      ["new", "ready", "user", null],
      ["ready", "new", "willy", "below_cutoff"],
      ["new", "ready", "willy", null],
    ]);
  });

  test("a hand-moved cold never-contacted lead stays cold after a refit that would qualify it", async () => {
    const serviceId = await createService();
    const loman = await company("loman.example");
    await userMove(loman, "cold");

    await fitted(loman, serviceId, 90, new Date(later.getTime() + HOUR));

    expect(await leadOf(loman)).toEqual(
      expect.objectContaining({ status: "cold", statusAt: later }),
    );
    expect((await moves(loman)).at(-1)).toEqual(["new", "cold", "user", null]);
  });

  test("willy does not disqualify a lead the user moved", async () => {
    const serviceId = await createService();
    const loman = await company("loman.example");
    await userMove(loman, "ready");

    await fitted(loman, serviceId, 80, new Date(later.getTime() + HOUR), [
      { text: "Mail is run in-house.", citationKeys: [MX_KEY] },
    ]);

    expect(await leadOf(loman)).toMatchObject({
      status: "new",
      statusReason: "llm_disqualified",
    });
    expect((await moves(loman)).at(-1)).toEqual(["ready", "new", "willy", "llm_disqualified"]);
  });
});
