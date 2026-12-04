import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  type Candidate,
  DEFAULT_FILTERS,
  JOBS,
  type Rule,
  type Signal,
  signalKey,
} from "@willy/shared";
import { and, eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import {
  companies,
  contacts,
  leads,
  leadTransitions,
  services,
  signalFirstSeen,
  signals,
  sources,
} from "../src/db/schema";
import { saveDraft } from "../src/drafts/save";
import { createEntry, deleteEntry } from "../src/entries/write";
import { enqueueStep } from "../src/flows/enqueue";
import { enqueue } from "../src/jobs/queue";
import { requalifyLead, requalifyService, setFlag } from "../src/leads/actions";
import { ensureLead, transitionLead } from "../src/leads/lifecycle";
import { sweepLeadRanks } from "../src/leads/rank-sweep";
import { refreshProspects } from "../src/leads/refresh-prospects";
import { enqueueFit } from "../src/qualify/enqueue";
import { markFitsDue, sweepSettledFits } from "../src/qualify/sweep";
import { requestReevaluation, requestReevaluations } from "../src/reevaluation/mark";
import { evaluateCompany } from "../src/rules/evaluate";
import { createWorkerToken } from "../src/workers/tokens";
import { factsDone } from "./facts-done";
import {
  ACTIVATED_AT,
  captureRefresh,
  claimFor,
  completeJob,
  drainReevaluations,
  resetDb,
  seedUser,
  testDb,
  whileCompanyHeld,
} from "./helpers";

let db: Db;
let refresh: ReturnType<typeof captureRefresh>;
let userId: string;
const t = new Date("2026-12-01T10:00:00Z");
const DAY = 86_400_000;

const MX_GOOGLE: Rule = {
  id: "mx-google",
  label: "Uses Google mail",
  kind: "signal",
  filter: 's.type == "mx_provider" && s.value.provider == "Google"',
  test: { op: "exists" },
  effect: { points: 30 },
};

const MX: Signal = {
  step: "dns",
  type: "mx_provider",
  value: { provider: "Google" },
  url: "https://loman.example",
  strength: "medium",
  observedAt: "2026-12-01T08:00:00.000Z",
};

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
  userId = (await seedUser(db)).id;
  refresh = captureRefresh();
});

afterEach(() => refresh.restore());

const subjects = () => refresh.messages.map((m) => m.subject).sort();
const clear = () => {
  refresh.messages.length = 0;
};
const lead = (id: string) => `refresh.lead.${id}`;
const card = (id: string) => `refresh.card.${id}`;
const log = (id: string) => `refresh.leadLog.${id}`;
const itemsOn = (subject: string) =>
  refresh.messages.filter((m) => m.subject === subject).flatMap((m) => m.itemIds);

async function service(slug = "mail", rules: Rule[] = [MX_GOOGLE]) {
  const [row] = await db
    .insert(services)
    .values({
      slug,
      name: `Service ${slug}`,
      pitch: "pitch",
      active: true,
      rules,
      llmThreshold: 25,
      activatedAt: ACTIVATED_AT,
    })
    .returning({ id: services.id });
  if (!row) throw new Error("service not created");
  return row.id;
}

/** A company with the MX signal and its lead, evaluated, with the messages so far cleared. */
async function company(domain = "loman.example") {
  const [row] = await db.insert(companies).values({ domain, name: domain }).returning();
  if (!row) throw new Error("company not created");
  await factsDone(db, row.id, t);
  const key = signalKey(MX);
  await db.insert(signals).values({
    companyId: row.id,
    step: MX.step,
    type: MX.type,
    value: MX.value,
    url: MX.url,
    strength: MX.strength,
    observedAt: new Date(MX.observedAt),
    key,
  });
  await db
    .insert(signalFirstSeen)
    .values({ companyId: row.id, key, firstSeenAt: new Date(MX.observedAt) });
  await db.transaction((tx) => evaluateCompany(tx, row.id, t));
  clear();
  return row;
}

describe("re-evaluation", () => {
  test("a mark publishes lead, queue and pipelines", async () => {
    const loman = await company();
    const biff = await company("biff.example");

    await db.transaction(async (tx) => {
      await requestReevaluation(tx, loman.id, t);
      expect(refresh.messages).toEqual([]);
    });
    expect(subjects()).toEqual([lead(loman.id), "refresh.pipelines", "refresh.queue"].sort());

    clear();
    await db.transaction((tx) => requestReevaluations(tx, [loman.id, biff.id], t));
    expect(subjects()).toEqual(
      [lead(loman.id), lead(biff.id), "refresh.pipelines", "refresh.queue"].sort(),
    );
  });

  test("a pass publishes the lead and its card", async () => {
    await service();
    const loman = await company();
    await db.transaction((tx) => requestReevaluation(tx, loman.id, t));
    clear();

    expect(await drainReevaluations(db, t)).toBe(1);

    expect(subjects()).toEqual(
      expect.arrayContaining([
        lead(loman.id),
        card(loman.id),
        "refresh.queue",
        "refresh.pipelines",
      ]),
    );
    expect(new Set(subjects()).size).toBe(subjects().length);
  });

  test("a pass that moves the lead publishes the transition as a log item", async () => {
    const loman = await company();
    await db.update(leads).set({ status: "ready" }).where(eq(leads.companyId, loman.id));
    await db.transaction((tx) => requestReevaluation(tx, loman.id, t));
    clear();

    await drainReevaluations(db, t);

    const [moved] = await db
      .select({ id: leadTransitions.id })
      .from(leadTransitions)
      .where(
        and(
          eq(leadTransitions.companyId, loman.id),
          eq(leadTransitions.toStatus, "new"),
          eq(leadTransitions.fromStatus, "ready"),
        ),
      );
    expect(moved).toBeDefined();
    expect(itemsOn(log(loman.id))).toEqual([moved?.id as string]);
  });
});

describe("lead and board", () => {
  test("the rank sweep's decay publishes the card", async () => {
    const loman = await company();
    await db
      .update(leads)
      .set({ score: 10, rankedAt: new Date(t.getTime() - 2 * DAY) })
      .where(eq(leads.companyId, loman.id));

    expect(await sweepLeadRanks(db, t)).toBe(1);

    expect(subjects()).toEqual(expect.arrayContaining([card(loman.id), lead(loman.id)]));
  });

  test("a new lead publishes its card, its lead and its first history row", async () => {
    const [row] = await db
      .insert(companies)
      .values({ domain: "loman.example", name: "Loman" })
      .returning();
    const id = row?.id as string;

    await db.transaction((tx) => ensureLead(tx, id, t));

    const [first] = await db
      .select({ id: leadTransitions.id })
      .from(leadTransitions)
      .where(eq(leadTransitions.companyId, id));
    expect(subjects()).toEqual([card(id), lead(id), log(id)].sort());
    expect(itemsOn(log(id))).toEqual([first?.id as string]);

    clear();
    await db.transaction((tx) => ensureLead(tx, id, t));
    expect(refresh.messages).toEqual([]);
  });

  test("a status move publishes lead, card and the transition as a log item", async () => {
    const loman = await company();

    const moved = await transitionLead(db, loman.id, { to: "contacted", services: [] }, t, userId);

    expect(subjects()).toEqual([card(loman.id), lead(loman.id), log(loman.id)].sort());
    expect(itemsOn(log(loman.id))).toEqual([moved.id]);
  });

  test("a refused move publishes nothing", async () => {
    const loman = await company();
    await transitionLead(db, loman.id, { to: "contacted", services: [] }, t, userId);
    clear();

    await expect(
      transitionLead(db, loman.id, { to: "contacted", services: [] }, t, userId),
    ).rejects.toThrow();

    expect(refresh.messages).toEqual([]);
  });

  test("requalifying a lead publishes lead, card and its reset as a log item", async () => {
    await service();
    const loman = await company();
    await transitionLead(db, loman.id, { to: "contacted", services: [] }, t, userId);
    clear();

    await requalifyLead(db, loman.id, undefined, t, userId);

    const [reset] = await db
      .select({ id: leadTransitions.id })
      .from(leadTransitions)
      .where(and(eq(leadTransitions.companyId, loman.id), eq(leadTransitions.reset, true)));
    expect(subjects()).toEqual(expect.arrayContaining([card(loman.id), lead(loman.id)]));
    expect(itemsOn(log(loman.id))).toEqual([reset?.id as string]);
  });

  test("requalifying a service publishes the lead and card of each company it queues", async () => {
    await service();
    const loman = await company();
    const biff = await company("biff.example");

    const out = await requalifyService(db, "mail", t);

    expect(out.queued).toBe(2);
    expect(subjects()).toEqual(
      expect.arrayContaining([card(loman.id), lead(loman.id), card(biff.id), lead(biff.id)]),
    );
  });

  test("flagging a signal publishes the lead and its card", async () => {
    await service();
    const loman = await company();

    await setFlag(db, loman.id, signalKey(MX), true, t);

    expect(subjects()).toEqual(expect.arrayContaining([card(loman.id), lead(loman.id)]));
  });
});

describe("log", () => {
  test("adding an entry publishes the entry id on the lead's log, the card and the lead", async () => {
    const loman = await company();

    const written = await createEntry(
      db,
      null,
      loman.id,
      { id: userId, name: "Willy" },
      { text: "Called Howard", attachmentIds: [] },
      t,
    );

    expect(subjects()).toEqual([card(loman.id), lead(loman.id), log(loman.id)].sort());
    expect(itemsOn(log(loman.id))).toEqual([written.id]);

    clear();
    await deleteEntry(db, loman.id, written.id, t);
    expect(subjects()).toEqual([card(loman.id), lead(loman.id), log(loman.id)].sort());
    expect(itemsOn(log(loman.id))).toEqual([written.id]);

    clear();
    expect(await deleteEntry(db, loman.id, written.id, t)).toBeNull();
    expect(refresh.messages).toEqual([]);
  });
});

describe("fits", () => {
  test("marking fits due and queueing a fit publish the lead", async () => {
    const mail = await service();
    const loman = await company();

    await db.transaction((tx) => markFitsDue(tx, loman.id));
    expect(subjects()).toEqual([lead(loman.id)]);

    clear();
    await db.transaction((tx) =>
      enqueueFit(tx, loman.id, mail, t, { priority: 1, expedite: false, trigger: "first" }),
    );
    expect(subjects()).toContain(lead(loman.id));
  });

  test("the settled fits sweep publishes the lead it queues for", async () => {
    await service();
    const loman = await company();

    expect(await sweepSettledFits(db, t)).toBe(1);

    expect(subjects()).toContain(lead(loman.id));
  });
});

describe("source runs and completions", () => {
  test("a source run that creates a company publishes its card", async () => {
    const workerId = (await createWorkerToken(db, "w1")).id;
    const [source] = await db
      .insert(sources)
      .values({ kind: "yc", name: "yc", config: {}, filters: DEFAULT_FILTERS })
      .returning({ id: sources.id });
    await enqueue(db, "source_run", { sourceId: source?.id, kind: "yc", config: {} }, { now: t });
    const [job] = await claimFor(db, workerId, ["net", "job:source_run"], 1, 60, { now: t });
    const candidate: Candidate = {
      name: "Loman",
      url: null,
      domain: "loman.example",
      sourceUrl: "https://list.example/loman",
      facts: {},
      tenders: [],
    };
    clear();

    await completeJob(db, job as NonNullable<typeof job>, { candidates: [candidate] }, { now: t });

    const [created] = await db
      .select({ id: companies.id })
      .from(companies)
      .where(eq(companies.domain, "loman.example"));
    expect(subjects()).toEqual(
      expect.arrayContaining([card(created?.id as string), lead(created?.id as string)]),
    );
  });

  test("a completion inside a held company publishes after its commit", async () => {
    const workerId = (await createWorkerToken(db, "w1")).id;
    const loman = await company();
    await db.transaction((tx) =>
      enqueueStep(tx, loman, "enrich_dns", "enrich_dns", { domain: loman.domain }, t),
    );
    const [job] = await claimFor(db, workerId, [...JOBS.enrich_dns.requires], 1, 60, { now: t });
    clear();
    let duringApply: string[] = [];

    await whileCompanyHeld(db, loman.id, async () => {
      await completeJob(
        db,
        job as NonNullable<typeof job>,
        { signals: [], addresses: [] },
        {
          now: t,
          afterApply: async () => {
            duringApply = subjects();
          },
        },
      );
      expect(subjects()).toEqual(
        expect.arrayContaining([lead(loman.id), "refresh.queue", "refresh.pipelines"]),
      );
    });

    expect(duringApply).toEqual([]);
  });
});

describe("7a writes", () => {
  test("saving a draft publishes its lead", async () => {
    await service("pentest");
    const loman = await company();
    const [biff] = await db
      .insert(contacts)
      .values({
        companyId: loman.id,
        name: "Biff Loman",
        nameKey: "biff loman",
        roleKinds: ["technical"],
        knownPersonally: true,
        createdAt: t,
        updatedAt: t,
      })
      .returning({ id: contacts.id });
    clear();

    const out = await saveDraft(
      db,
      loman.id,
      {
        serviceSlug: "pentest",
        roleKind: "technical",
        contactId: biff?.id,
        channels: { email: { subject: "Hi", body: "Body" } },
      },
      { userId, via: "web" },
      t,
    );

    expect("ok" in out).toBe(true);
    expect(subjects()).toEqual([lead(loman.id)]);
  });

  test("the contacts refresh publishes the lead of each company it merges", async () => {
    const [row] = await db
      .insert(companies)
      .values({ domain: "loman.example", name: "Loman" })
      .returning();
    const id = row?.id as string;
    await db.insert(leads).values({ companyId: id, status: "new", statusAt: t });
    await db.insert(signals).values({
      companyId: id,
      step: "facts",
      type: "leader",
      value: { name: "Willy Loman", role: "founder", sources: ["https://loman.example/about"] },
      url: "https://loman.example/about",
      strength: "strong",
      observedAt: t,
      key: "leader:willy loman",
    });
    clear();

    const out = await refreshProspects(db, t, { flows: ["contacts"], limit: 200, dryRun: false });

    expect(out.contacts?.queued).toBe(1);
    expect(subjects()).toEqual([lead(id)]);
  });
});
