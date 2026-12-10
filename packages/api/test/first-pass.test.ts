import { beforeEach, describe, expect, test } from "bun:test";
import {
  type Candidate,
  DEFAULT_FILTERS,
  FACTS_NODES,
  JOBS,
  type JobType,
  RUN_DAYS,
  type Rule,
  type Signal,
  signalKey,
} from "@willy/shared";
import { silentLogger } from "@willy/shared/log";
import { and, eq, gte, inArray } from "drizzle-orm";
import { startFirstPass } from "../src/companies/first-pass";
import type { Db } from "../src/db/client";
import {
  companies,
  jobs,
  leads,
  reevaluations,
  services,
  signalFirstSeen,
  signals,
  sources,
} from "../src/db/schema";
import { noIssues } from "../src/issues/record";
import { enqueue, fail } from "../src/jobs/queue";
import { requalifyLead } from "../src/leads/actions";
import { ensureLead, transitionLead } from "../src/leads/lifecycle";
import { HIGH_PRIORITY } from "../src/qualify/enqueue";
import { markFitsDue, sweepSettledFits } from "../src/qualify/sweep";
import { reevaluateRound } from "../src/reevaluation/loop";
import type { reevaluateCompany } from "../src/reevaluation/pass";
import { evaluateCompany } from "../src/rules/evaluate";
import { addManualBatch, addManualCompany } from "../src/sources/manual";
import { seedSources } from "../src/sources/seed";
import { sourceRunPayload } from "../src/sources/tenders";
import { createWorkerToken } from "../src/workers/tokens";
import { factsDone } from "./facts-done";
import {
  ACTIVATED_AT,
  claimFor,
  completeJob,
  drainReevaluations,
  testApp,
  webSearchOffered,
} from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let clock: Date;
let db: Db;
let workerId: string;
let userId: string;
let manualId: string;
let mail: string;

const t = new Date("2026-12-01T10:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 3_600_000;
const at = (ms: number) => new Date(t.getTime() + ms);
const LLM_CAPS = ["llm:ollama:qwen3:32b", "job:qualify_fit"];
/** Seeding a backlog and sweeping 50 companies runs a few hundred queries, past bun's 5 s default under load. */
const BACKLOG_MS = 30_000;
const RULE_SCORE = 7;

const MX_GOOGLE: Rule = {
  id: "mx-google",
  label: "Uses Google mail",
  kind: "signal",
  filter: 's.type == "mx_provider" && s.value.provider == "Google"',
  test: { op: "exists" },
  effect: { points: RULE_SCORE },
};

const NGINX: Rule = {
  id: "nginx",
  label: "Runs nginx",
  kind: "signal",
  filter: 's.type == "tech" && s.value.name == "Nginx"',
  test: { op: "exists" },
  effect: { points: 3 },
};

function mx(domain: string): Signal {
  return {
    step: "dns",
    type: "mx_provider",
    value: { provider: "Google" },
    url: `https://${domain}`,
    strength: "medium",
    observedAt: "2026-12-01T08:00:00.000Z",
  };
}

const ENRICH_FOLLOW_UPS = [
  "enrich_subdomains",
  "enrich_jobs",
  "enrich_github",
  "wikidata_lookup",
] as const;

/** Leases the one queued job of `type` and completes it with `result` at `now`. */
async function land(type: JobType, result: unknown, now: Date) {
  const [job] = await claimFor(db, workerId, [...JOBS[type].requires], 1, 60, { now });
  if (job?.type !== type) throw new Error(`${type} not claimed`);
  expect(await completeJob(db, job, result, { now })).toBe("ok");
}

/** Lands the company's dns, http and crawl at `now` and runs the pass; its rule passes when `passing`. */
async function enrich(
  domain: string,
  now: Date,
  opts: { passing?: boolean; keywords?: string[]; teamSize?: number } = {},
) {
  const { passing = true, keywords = ["machine tools"], teamSize } = opts;
  await land("enrich_dns", { signals: passing ? [mx(domain)] : [] }, now);
  await land("enrich_http", { signals: [], finalUrl: `https://${domain}/` }, now);
  await land(
    "enrich_pages",
    {
      signals: [],
      pages: [],
      links: { careers: [], github: [] },
      orgData:
        teamSize === undefined
          ? []
          : [
              {
                url: `https://${domain}/about`,
                numberOfEmployees: { value: teamSize },
                founders: [],
              },
            ],
      siteMeta: { keywords },
    },
    now,
  );
  await drainReevaluations(db, now);
}

async function addCompany(domain: string, now = t): Promise<string> {
  const added = await addManualCompany(db, manualId, domain, userId, now, silentLogger);
  if (typeof added === "string" || !added.added) throw new Error(`${domain} not added`);
  return added.companyId;
}

/** Runs a list source at `now` that finds the domain; returns the company's id. */
async function listCompany(domain: string, now = t): Promise<string> {
  const [source] = await db
    .insert(sources)
    .values({
      kind: "list",
      name: "Hand-picked list",
      config: {
        url: "https://list.example/list.md",
        format: "markdown",
        columns: { name: "Company", domain: "Domain" },
        extraColumns: [],
      },
      filters: DEFAULT_FILTERS,
    })
    .returning();
  if (!source) throw new Error("list source not created");
  const candidate: Candidate = {
    name: "Acme Tools",
    url: null,
    domain,
    sourceUrl: `https://list.example/${domain}`,
    facts: {},
    tenders: [],
  };
  await enqueue(db, "source_run", sourceRunPayload(source, now), { now });
  await land("source_run", { candidates: [candidate] }, now);
  return (await companyOf(domain)).id;
}

async function companyOf(domain: string) {
  const [row] = await db.select().from(companies).where(eq(companies.domain, domain));
  if (!row) throw new Error(`no company ${domain}`);
  return row;
}

/** Ends the company's queued facts steps as failed, so its facts count as finished. */
async function endFacts(domain: string) {
  const { id } = await companyOf(domain);
  await db
    .update(jobs)
    .set({ status: "failed" })
    .where(
      and(
        eq(jobs.companyId, id),
        eq(jobs.status, "queued"),
        inArray(jobs.flowNode, [...FACTS_NODES]),
      ),
    );
}

/** The priority of the active job under this key. */
async function priorityOf(key: string): Promise<number | undefined> {
  const [row] = await db
    .select({ priority: jobs.priority })
    .from(jobs)
    .where(and(eq(jobs.idempotencyKey, key), inArray(jobs.status, ["queued", "leased"])));
  return row?.priority;
}

const stepPriority = (type: string, domain: string) =>
  priorityOf(`flow:${type === "wikidata_lookup" ? "wikidata" : type}:${domain}`);
const fitPriority = (companyId: string) => priorityOf(`fit:${companyId}:${mail}`);

/** The priorities of the embed jobs queued at or after `since`. */
async function embedPriorities(since: Date): Promise<number[]> {
  const rows = await db
    .select({ priority: jobs.priority })
    .from(jobs)
    .where(
      and(eq(jobs.type, "embed_texts"), eq(jobs.status, "queued"), gte(jobs.createdAt, since)),
    );
  return rows.map((r) => r.priority);
}

async function firstPassAt(companyId: string) {
  const [row] = await db
    .select({ at: companies.firstPassAt })
    .from(companies)
    .where(eq(companies.id, companyId));
  return row?.at;
}

/** Clicks Refresh signals on the company's lead at `now`. */
async function refresh(companyId: string, now: Date) {
  clock = now;
  const res = await app.request(`/companies/${companyId}/enrich`, { method: "POST" });
  expect(res.status).toBe(202);
}

const sweep = (now: Date, limit?: number) => sweepSettledFits(db, now, noIssues, limit);

async function claimFit(now: Date) {
  const [job] = await claimFor(db, workerId, LLM_CAPS, 1, 3600, { now });
  if (!job) throw new Error("fit job not claimed");
  return job;
}

async function landFit(now: Date) {
  const output = {
    rationale: [{ text: "Uses Google mail.", citations: ["s1"] }],
    disqualifiers: [],
    score: 72,
  };
  expect(await completeJob(db, await claimFit(now), { output }, { now })).toBe("ok");
}

/** A settled company with a lead and this signal, evaluated at `now`. */
async function evaluatedCompany(domain: string, signal: Signal, now: Date) {
  const [row] = await db
    .insert(companies)
    .values({ domain, name: domain, lastEnrichedAt: now })
    .returning();
  if (!row) throw new Error("company not created");
  await db.insert(signals).values({
    companyId: row.id,
    step: signal.step,
    type: signal.type,
    value: signal.value,
    url: signal.url,
    strength: signal.strength,
    observedAt: new Date(signal.observedAt),
    key: signalKey(signal),
  });
  await db.insert(signalFirstSeen).values({
    companyId: row.id,
    key: signalKey(signal),
    firstSeenAt: new Date(signal.observedAt),
  });
  await db.transaction(async (tx) => {
    await ensureLead(tx, row.id, now);
    await evaluateCompany(tx, row.id, now);
  });
  return row.id;
}

beforeEach(async () => {
  clock = t;
  const setup = await testApp({ now: () => clock });
  ({ app, db } = setup);
  userId = setup.user.id;
  workerId = (await createWorkerToken(db, "w1")).id;
  await seedSources(db);
  const [manual] = await db.select().from(sources).where(eq(sources.kind, "manual"));
  if (!manual) throw new Error("no Manual source");
  manualId = manual.id;
  const [service] = await db
    .insert(services)
    .values({
      slug: "mail",
      name: "Mail review",
      pitch: "mail pitch",
      priorityWeight: 1,
      active: true,
      activatedAt: ACTIVATED_AT,
      rules: [MX_GOOGLE, NGINX],
      llmThreshold: 5,
    })
    .returning({ id: services.id });
  if (!service) throw new Error("service not created");
  mail = service.id;
});

describe("a manual add's first pass", () => {
  test("a manual add queues its enrich chain at HIGH_PRIORITY", async () => {
    const domain = "acme-tools.io";
    await addCompany(domain);
    expect(await stepPriority("enrich_dns", domain)).toBe(HIGH_PRIORITY);
    expect(await stepPriority("enrich_http", domain)).toBe(HIGH_PRIORITY);

    await land("enrich_http", { signals: [], finalUrl: `https://${domain}/` }, t);
    expect(await stepPriority("enrich_pages", domain)).toBe(HIGH_PRIORITY);

    await land("enrich_pages", { signals: [], pages: [], links: { careers: [], github: [] } }, t);
    for (const type of ENRICH_FOLLOW_UPS) {
      expect({ type, priority: await stepPriority(type, domain) }).toEqual({
        type,
        priority: HIGH_PRIORITY,
      });
    }
  });

  test("a first-pass company's embeds and fits queue at HIGH_PRIORITY flat", async () => {
    const id = await addCompany("acme-tools.io");
    await enrich("acme-tools.io", t);
    expect(await embedPriorities(t)).toEqual([HIGH_PRIORITY]);

    await endFacts("acme-tools.io");
    expect(await sweep(at(2 * HOUR))).toBe(1);
    expect(await fitPriority(id)).toBe(HIGH_PRIORITY);
  });

  test("a source-found company's jobs keep their normal priority", async () => {
    const domain = "acme-tools.io";
    const id = await listCompany(domain);
    expect(await stepPriority("enrich_dns", domain)).toBe(0);
    expect(await stepPriority("enrich_http", domain)).toBe(0);
    await enrich(domain, t);
    for (const type of ENRICH_FOLLOW_UPS) expect(await stepPriority(type, domain)).toBe(0);
    expect(await embedPriorities(t)).toEqual([0]);
    expect(await firstPassAt(id)).toBeNull();

    await endFacts("acme-tools.io");
    expect(await sweep(at(2 * HOUR))).toBe(1);
    expect(await fitPriority(id)).toBe(RULE_SCORE);
  });

  test("a bulk add's jobs keep the normal priority of a newly found company", async () => {
    const domain = "acme-tools.io";
    const batch = await addManualBatch(db, manualId, [domain], userId, t, silentLogger);
    if (typeof batch === "string") throw new Error("batch refused");
    const id = batch.results[0]?.companyId ?? "";
    expect(await stepPriority("enrich_dns", domain)).toBe(0);
    expect(await stepPriority("enrich_http", domain)).toBe(0);
    await enrich(domain, t);
    for (const type of ENRICH_FOLLOW_UPS) expect(await stepPriority(type, domain)).toBe(0);
    expect(await embedPriorities(t)).toEqual([0]);
    expect(await firstPassAt(id)).toBeNull();

    await endFacts(domain);
    expect(await sweep(at(2 * HOUR))).toBe(1);
    expect(await fitPriority(id)).toBe(RULE_SCORE);
  });

  test("the first pass ends when the sweep queues its first fits", async () => {
    const id = await addCompany("acme-tools.io");
    await enrich("acme-tools.io", t);
    expect(await firstPassAt(id)).toEqual(t);

    await endFacts("acme-tools.io");
    expect(await sweep(at(2 * HOUR))).toBe(1);
    expect(await firstPassAt(id)).toBeNull();
    expect(await fitPriority(id)).toBe(HIGH_PRIORITY);
  });

  test("a first fit retried after a failed attempt keeps HIGH_PRIORITY", async () => {
    const listed = await listCompany("listed.io", at(-HOUR));
    await enrich("listed.io", at(-HOUR));
    await endFacts("listed.io");
    expect(await sweep(at(HOUR))).toBe(1);
    expect(await fitPriority(listed)).toBe(RULE_SCORE);
    const manual = await addCompany("acme-tools.io", at(HOUR));
    await enrich("acme-tools.io", at(HOUR));
    await endFacts("acme-tools.io");
    expect(await sweep(at(3 * HOUR))).toBe(1);

    const first = await claimFit(at(3 * HOUR));
    expect(first.payload).toMatchObject({ companyId: manual });
    const ended = await fail(db, first.id, first.leaseToken, "model down", { now: at(3 * HOUR) });
    expect(ended).toMatchObject({ failed: false });
    expect(await fitPriority(manual)).toBe(HIGH_PRIORITY);

    const retried = await claimFit(at(3 * HOUR + MINUTE));
    expect(retried.id).toBe(first.id);
  });

  test("a refresh during the first pass queues at HIGH_PRIORITY", async () => {
    const domain = "acme-tools.io";
    const id = await addCompany(domain);
    await land("enrich_dns", { signals: [mx(domain)] }, t);
    await land("enrich_http", { signals: [], finalUrl: `https://${domain}/` }, t);

    await refresh(id, at(MINUTE));
    expect(await firstPassAt(id)).toEqual(t);
    expect(await stepPriority("enrich_dns", domain)).toBe(HIGH_PRIORITY);
    expect(await stepPriority("enrich_http", domain)).toBe(HIGH_PRIORITY);
  });

  test("a refresh after the first pass queues at normal priority", async () => {
    const id = await addCompany("acme-tools.io");
    await enrich("acme-tools.io", t);
    await endFacts("acme-tools.io");
    expect(await sweep(at(2 * HOUR))).toBe(1);
    await landFit(at(2 * HOUR));

    const later = at(3 * HOUR);
    await refresh(id, later);
    expect(await stepPriority("enrich_dns", "acme-tools.io")).toBe(0);
    expect(await stepPriority("enrich_http", "acme-tools.io")).toBe(0);
    await enrich("acme-tools.io", later, { keywords: ["precision tooling"], teamSize: 12 });
    await db.transaction((tx) => markFitsDue(tx, id));
    await drainReevaluations(db, later);
    expect(await embedPriorities(later)).toEqual([0]);

    expect(await sweep(at(5 * HOUR))).toBe(1);
    expect(await fitPriority(id)).toBe(RULE_SCORE);
  });

  test("a company passing no service ends its first pass at the sweep", async () => {
    const id = await addCompany("acme-tools.io");
    await enrich("acme-tools.io", t, { passing: false });
    expect(await firstPassAt(id)).toEqual(t);

    await endFacts("acme-tools.io");
    expect(await sweep(at(2 * HOUR))).toBe(0);
    expect(await firstPassAt(id)).toBeNull();
  });

  test("a lead moved out of the prospect states ends the first pass", async () => {
    const id = await addCompany("acme-tools.io");
    expect(await firstPassAt(id)).toEqual(t);
    await transitionLead(db, id, { to: "contacted", services: ["mail"] }, t, userId);
    expect(await firstPassAt(id)).toBeNull();

    await enrich("acme-tools.io", t);
    expect(await embedPriorities(t)).toEqual([0]);
  });

  test("a step still queued when the first pass ends drops to normal priority, and so do its follow-ups", async () => {
    const domain = "acme-tools.io";
    const id = await addCompany(domain);
    await land("enrich_dns", { signals: [mx(domain)] }, t);
    await land("enrich_http", { signals: [], finalUrl: `https://${domain}/` }, t);
    await drainReevaluations(db, t);
    expect(await stepPriority("enrich_pages", domain)).toBe(HIGH_PRIORITY);

    await factsDone(db, id, at(-(RUN_DAYS + 1) * 24 * HOUR));
    expect(await sweep(at(2 * HOUR))).toBe(1);
    expect(await firstPassAt(id)).toBeNull();
    expect(await fitPriority(id)).toBe(HIGH_PRIORITY);
    expect(await stepPriority("enrich_pages", domain)).toBe(0);

    await land(
      "enrich_pages",
      { signals: [], pages: [], links: { careers: [], github: [] } },
      at(3 * HOUR),
    );
    for (const type of ENRICH_FOLLOW_UPS) expect(await stepPriority(type, domain)).toBe(0);
  });

  test("a step leased when the first pass ends passes normal priority to its follow-ups", async () => {
    const domain = "acme-tools.io";
    const id = await addCompany(domain);
    await land("enrich_http", { signals: [], finalUrl: `https://${domain}/` }, t);
    const [crawl] = await claimFor(db, workerId, [...JOBS.enrich_pages.requires], 1, 600, {
      now: t,
    });
    if (crawl?.type !== "enrich_pages") throw new Error("enrich_pages not claimed");
    expect(await stepPriority("enrich_pages", domain)).toBe(HIGH_PRIORITY);

    await transitionLead(db, id, { to: "contacted", services: ["mail"] }, t, userId);
    const crawlResult = { signals: [], pages: [], links: { careers: [], github: [] } };
    expect(await completeJob(db, crawl, crawlResult, { now: t })).toBe("ok");

    for (const type of ENRICH_FOLLOW_UPS) expect(await stepPriority(type, domain)).toBe(0);
  });

  test("a step leased when the first pass ends and then retried runs at normal priority", async () => {
    const domain = "acme-tools.io";
    const id = await addCompany(domain);
    await land("enrich_http", { signals: [], finalUrl: `https://${domain}/` }, t);
    const [crawl] = await claimFor(db, workerId, [...JOBS.enrich_pages.requires], 1, 600, {
      now: t,
    });
    if (crawl?.type !== "enrich_pages") throw new Error("enrich_pages not claimed");

    await transitionLead(db, id, { to: "contacted", services: ["mail"] }, t, userId);
    const ended = await fail(db, crawl.id, crawl.leaseToken, "site down", { now: t });
    expect(ended).toMatchObject({ failed: false });

    expect(await stepPriority("enrich_pages", domain)).toBe(0);
  });

  test("a Re-qualify is leased before an earlier first-pass fit", async () => {
    const manual = await addCompany("acme-tools.io");
    await enrich("acme-tools.io", t);
    await endFacts("acme-tools.io");
    expect(await sweep(at(2 * HOUR))).toBe(1);
    const nginx: Signal = {
      step: "http",
      type: "tech",
      value: { name: "Nginx" },
      url: "https://other.io",
      strength: "medium",
      observedAt: "2026-12-01T08:00:00.000Z",
    };
    const other = await evaluatedCompany("other.io", nginx, at(2 * HOUR));
    await requalifyLead(db, other, "mail", at(2 * HOUR + MINUTE), userId);
    expect(await fitPriority(manual)).toBe(HIGH_PRIORITY);
    expect(await fitPriority(other)).toBe(HIGH_PRIORITY + 3);

    const leased = await claimFit(at(2 * HOUR + 2 * MINUTE));
    expect(leased.payload).toMatchObject({ companyId: other });
  });
});

describe("a first pass's facts run", () => {
  test("a first-pass company's facts run starts from the sweep at HIGH_PRIORITY", async () => {
    const seeded = at(-2 * HOUR);
    const zeta = await evaluatedCompany("zeta.io", mx("zeta.io"), seeded);
    await db.transaction((tx) => startFirstPass(tx, zeta, seeded));
    await webSearchOffered(db, t);

    expect(await sweep(t)).toBe(0);

    expect(await stepPriority("wikidata_lookup", "zeta.io")).toBe(HIGH_PRIORITY);
    expect(await stepPriority("search", "zeta.io")).toBe(HIGH_PRIORITY);
    expect(await fitPriority(zeta)).toBeUndefined();
  });
});

describe("first-pass companies ahead of a backlog", () => {
  test(
    "a first-pass company is swept for fits ahead of a backlog",
    async () => {
      const seeded = at(-2 * HOUR);
      const backlog = await db
        .insert(companies)
        .values(
          Array.from({ length: 51 }, (_, i) => {
            const domain = `a${String(i).padStart(2, "0")}.io`;
            return { domain, name: domain, lastEnrichedAt: seeded };
          }),
        )
        .returning({ id: companies.id, domain: companies.domain });
      await db
        .insert(leads)
        .values(
          backlog.map((c) => ({ companyId: c.id, status: "new" as const, statusAt: seeded })),
        );
      const zeta = await evaluatedCompany("zeta.io", mx("zeta.io"), seeded);
      await db.transaction((tx) => startFirstPass(tx, zeta, seeded));

      for (const c of [...backlog.map((b) => b.id), zeta]) await factsDone(db, c, seeded);
      await sweep(t, 50);

      expect(await fitPriority(zeta)).toBe(HIGH_PRIORITY);
      const last = backlog.find((c) => c.domain === "a50.io");
      const [lead] = await db
        .select({ checked: leads.fitsCheckedAt })
        .from(leads)
        .where(eq(leads.companyId, last?.id as string));
      expect(lead?.checked).toBeNull();
    },
    BACKLOG_MS,
  );

  test(
    "a first-pass company is re-evaluated ahead of older marks",
    async () => {
      const older = await db
        .insert(companies)
        .values(
          Array.from({ length: 200 }, (_, i) => ({
            domain: `b${String(i).padStart(3, "0")}.io`,
            name: `b${i}`,
          })),
        )
        .returning({ id: companies.id });
      await db.insert(reevaluations).values(
        older.map((c, i) => ({
          companyId: c.id,
          requested: 1,
          requestedAt: at(-HOUR + i * 1_000),
        })),
      );
      const id = await addCompany("acme-tools.io");
      await db
        .insert(reevaluations)
        .values({ companyId: id, requested: 1, requestedAt: t })
        .onConflictDoUpdate({
          target: reevaluations.companyId,
          set: { requested: 1, done: 0, requestedAt: t },
        });

      const passed: string[] = [];
      const record: typeof reevaluateCompany = async (_tx, companyId) => {
        passed.push(companyId);
      };
      await reevaluateRound(db, t, { logger: silentLogger, issues: noIssues }, record);

      expect(passed).toHaveLength(200);
      expect(passed[0]).toBe(id);
    },
    BACKLOG_MS,
  );
});
