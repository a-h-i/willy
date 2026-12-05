import {
  type ENRICH_NODES,
  FACTS_NODES,
  type FlowIssueKind,
  type ResearchModelSetting,
  RUN_DAYS,
  researchRequirement,
} from "@willy/shared";
import { type Logger, silentLogger } from "@willy/shared/log";
import { and, asc, eq, isNull, type SQL, sql } from "drizzle-orm";
import { firstPassPriority, inFirstPass } from "../companies/first-pass";
import { lockCompany } from "../companies/lock";
import { mergeContacts } from "../contacts/merge";
import type { Db } from "../db/client";
import {
  companies,
  contacts,
  enrichSteps,
  fits,
  flowRuns,
  jobs,
  leads,
  ruleResults,
  services,
  signals,
} from "../db/schema";
import { BACKFILL_PRIORITY, startFactsRun, unstartedRun } from "../flows/backfill";
import { startEnrich } from "../flows/enrich";
import { errorMessage, issueRecorder } from "../issues/record";
import { type AfterCommit, type ApplyContext, runAfterCommit } from "../jobs/after-commit";
import type { Tx } from "../jobs/queue";
import { enqueueFit, HIGH_PRIORITY, lockFitJobs } from "../qualify/enqueue";
import { oldPromptFits } from "../qualify/refit";
import { enrichActive, evidenceActive, markFitsDue } from "../qualify/sweep";
import { researchDecision, researchDueSql, researchReady, startResearch } from "../research/due";
import { recordResearchFailures } from "../research/store";
import { getLlmSettings } from "../settings/repo";
import { isProspect } from "./prospect";

export const REFRESH_FLOWS = ["signals", "facts", "runs", "contacts", "research", "fits"] as const;
export type RefreshFlow = (typeof REFRESH_FLOWS)[number];

export interface RefreshOptions {
  /** Run in `REFRESH_FLOWS` order whatever order they are given in. */
  flows: RefreshFlow[];
  /** With `fits`: only fits whose current fit used another prompt version. */
  version?: string;
  /** Companies each flow queues at most. */
  limit: number;
  dryRun: boolean;
}

export interface FlowCounts {
  queued: number;
  alreadyQueued: number;
  /** Fits left to the settled-fits sweep until the company's enrichment and facts land. */
  deferred: number;
  skipped: number;
  failed: number;
}

interface Company {
  id: string;
  domain: string;
  name: string;
}

/** One kind of refresh: which prospects it is for, when their work is already queued, when it must wait, and how to queue it. */
interface FlowDef {
  eligible: SQL;
  queued: SQL;
  /** True while the work must wait; `defer` then runs instead of `queue`. */
  held: SQL;
  defer?: (tx: Tx, companyId: string, now: Date) => Promise<void>;
  /** Locks taken before the company row lock. */
  lockFirst?: (tx: Tx, companyId: string) => Promise<unknown>;
  /** False when the work turned out not to be due. */
  queue: (tx: Tx, company: Company, now: Date, ctx: ApplyContext) => Promise<boolean>;
}

const REFRESH_FAILED: FlowIssueKind = "backfill_failed";
const ACTIVE = sql`('queued', 'leased')`;
const never = sql`false`;

const nodeList = (nodes: readonly string[]) =>
  sql.join(
    nodes.map((n) => sql`${n}`),
    sql`, `,
  );

/** True when a step of one of the nodes is queued or leased for the company. */
function stepActive(nodes: readonly string[]): SQL {
  return sql`EXISTS (SELECT 1 FROM ${jobs} WHERE ${jobs.companyId} = ${companies.id}
    AND ${jobs.flowNode} IN (${nodeList(nodes)}) AND ${jobs.status} IN ${ACTIVE})`;
}

const ENRICH_START = [
  "enrich_dns",
  "enrich_http",
] as const satisfies (typeof ENRICH_NODES)[number][];

/** Background priority, or the first pass's while a manual add's first pass runs; the caller holds the company row lock. */
const backgroundPriority = (tx: Tx, companyId: string) =>
  firstPassPriority(tx, companyId, BACKFILL_PRIORITY);

const signalsFlow: FlowDef = {
  eligible: sql`true`,
  queued: stepActive(ENRICH_START),
  held: never,
  async queue(tx, company, now) {
    await startEnrich(tx, company, now, await backgroundPriority(tx, company.id));
    return true;
  },
};

const RUN_MS = RUN_DAYS * 86_400_000;

/** True for a company whose crawl has landed at least once. */
const crawled = sql`EXISTS (SELECT 1 FROM ${enrichSteps}
  WHERE ${enrichSteps.companyId} = ${companies.id} AND ${enrichSteps.step} = 'pages')`;

/** Restarts the facts run now, or with `afterCrawl`, expires it so the next crawl landing starts it on the new pages. */
function factsFlow(afterCrawl: boolean): FlowDef {
  return {
    eligible: crawled,
    queued: stepActive(FACTS_NODES),
    held: never,
    async queue(tx, company, now, ctx) {
      if (!afterCrawl) {
        return startFactsRun(tx, company, now, ctx, await backgroundPriority(tx, company.id), true);
      }
      const expired = new Date(now.getTime() - RUN_MS - 1);
      await tx
        .update(flowRuns)
        .set({
          startedAt: sql`least(${flowRuns.startedAt}, ${expired.toISOString()}::timestamptz)`,
        })
        .where(eq(flowRuns.companyId, company.id));
      return true;
    },
  };
}

const runsFlow: FlowDef = {
  eligible: unstartedRun ?? never,
  queued: stepActive(FACTS_NODES),
  held: never,
  async queue(tx, company, now, ctx) {
    return startFactsRun(tx, company, now, ctx, await backgroundPriority(tx, company.id));
  },
};

/** Merges contacts for a company with a `leader` fact and no contact. */
const contactsFlow: FlowDef = {
  eligible: sql`(EXISTS (SELECT 1 FROM ${signals} WHERE ${signals.companyId} = ${companies.id}
      AND ${signals.step} = 'facts' AND ${signals.type} = 'leader')
    AND NOT EXISTS (SELECT 1 FROM ${contacts} WHERE ${contacts.companyId} = ${companies.id}))`,
  queued: never,
  held: never,
  async queue(tx, company, now) {
    await mergeContacts(tx, company.id, now);
    return true;
  },
};

/** Queues research for a prospect whose research is due, as the research decision says, at background priority. */
function researchFlow(research: ResearchModelSetting, now: Date): FlowDef {
  return {
    eligible: sql`(${researchReady(sql`${companies.id}`, now)}
      AND ${researchDueSql(sql`${companies.id}`, now, researchRequirement(research))})`,
    queued: stepActive(["research", "traits"]),
    held: never,
    async queue(tx, company, at) {
      const decision = await researchDecision(tx, company.id, at, { firstPass: false });
      return startResearch(tx, company, decision, at, await backgroundPriority(tx, company.id));
    },
  };
}

/** The company's services a fit refresh is for: active ones its rules pass, or with `version`, those whose current fit is of an old prompt. */
function fitTargets(
  companyId: SQL,
  version: string | undefined,
  research: ResearchModelSetting | null,
  now: Date,
): SQL {
  if (version === undefined) {
    return sql`SELECT ${ruleResults.serviceId} AS service_id FROM ${ruleResults}
      JOIN ${services} ON ${services.id} = ${ruleResults.serviceId}
      WHERE ${ruleResults.companyId} = ${companyId} AND ${ruleResults.passed}
        AND NOT ${ruleResults.disqualified} AND ${services.active}`;
  }
  return oldPromptFits(companyId, version, research, now);
}

/** The fit targets with no fit job queued or leased. */
function unqueuedFitTargets(
  companyId: SQL,
  version: string | undefined,
  research: ResearchModelSetting | null,
  now: Date,
): SQL {
  return sql`SELECT t.service_id FROM (${fitTargets(companyId, version, research, now)}) t
    WHERE NOT EXISTS (SELECT 1 FROM ${jobs}
      WHERE ${jobs.idempotencyKey} = 'fit:' || ${companyId} || ':' || t.service_id
        AND ${jobs.status} IN ${ACTIVE})`;
}

function fitsFlow(
  version: string | undefined,
  research: ResearchModelSetting | null,
  now: Date,
): FlowDef {
  const id = sql`${companies.id}`;
  return {
    eligible: sql`EXISTS (${fitTargets(id, version, research, now)})`,
    queued: sql`NOT EXISTS (${unqueuedFitTargets(id, version, research, now)})`,
    held: sql`(${evidenceActive(id)} OR ${enrichActive(id, now)})`,
    async defer(tx, companyId, at) {
      await tx
        .update(fits)
        .set({ staleAt: at })
        .where(
          and(
            eq(fits.companyId, companyId),
            isNull(fits.supersededAt),
            isNull(fits.staleAt),
            sql`${fits.serviceId} IN (${fitTargets(sql`${companyId}::uuid`, version, research, now)})`,
          ),
        );
      await markFitsDue(tx, companyId);
    },
    async lockFirst(tx, companyId) {
      const active = await tx
        .select({ id: services.id })
        .from(services)
        .where(eq(services.active, true))
        .orderBy(asc(services.id));
      await lockFitJobs(
        tx,
        companyId,
        active.map((s) => s.id),
      );
    },
    async queue(tx, company, now) {
      const due = await tx.execute<{ service_id: string }>(
        sql`${unqueuedFitTargets(sql`${company.id}::uuid`, version, research, now)} ORDER BY 1`,
      );
      const priority = (await inFirstPass(tx, company.id)) ? HIGH_PRIORITY : BACKFILL_PRIORITY;
      for (const { service_id: serviceId } of due) {
        await enqueueFit(tx, company.id, serviceId, now, {
          priority,
          expedite: false,
          trigger: version === undefined ? "refreshed" : "prompt_changed",
        });
      }
      return due.length > 0;
    },
  };
}

/** The flow's definition; null for research while it is off. */
function flowDef(
  flow: RefreshFlow,
  opts: RefreshOptions,
  now: Date,
  research: ResearchModelSetting | null,
): FlowDef | null {
  switch (flow) {
    case "signals":
      return signalsFlow;
    case "facts":
      return factsFlow(opts.flows.includes("signals"));
    case "runs":
      return runsFlow;
    case "contacts":
      return contactsFlow;
    case "research":
      return research === null ? null : researchFlow(research, now);
    case "fits":
      return fitsFlow(opts.version, research, now);
  }
}

/** Best first: lead score, then the best rule score of an active service, then domain. */
const bestFirst = [
  sql`${leads.score} DESC NULLS LAST`,
  sql`(SELECT max(rr.score) FROM ${ruleResults} rr JOIN ${services} sv ON sv.id = rr.service_id
    WHERE rr.company_id = ${companies.id} AND sv.active) DESC NULLS LAST`,
  asc(companies.domain),
];

function prospects(db: Db | Tx, where: SQL | undefined, held: SQL) {
  return db
    .select({ id: companies.id, domain: companies.domain, held: sql<boolean>`${held}` })
    .from(companies)
    .innerJoin(leads, eq(leads.companyId, companies.id))
    .where(and(isProspect, where));
}

async function countProspects(db: Db, where: SQL): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(companies)
    .innerJoin(leads, eq(leads.companyId, companies.id))
    .where(and(isProspect, where));
  return row?.n ?? 0;
}

type Outcome = "queued" | "alreadyQueued" | "deferred" | "skipped";

/** Queues one company's work under its locks, after checking again that it is still due. */
async function queueOne(
  db: Db,
  def: FlowDef,
  companyId: string,
  now: Date,
  ctx: ApplyContext,
): Promise<Outcome> {
  return db.transaction(async (tx) => {
    await def.lockFirst?.(tx, companyId);
    if (!(await lockCompany(tx, companyId))) return "skipped";
    const [row] = await tx
      .select({
        id: companies.id,
        domain: companies.domain,
        name: companies.name,
        queued: sql<boolean>`${def.queued}`,
        held: sql<boolean>`${def.held}`,
      })
      .from(companies)
      .innerJoin(leads, eq(leads.companyId, companies.id))
      .where(and(eq(companies.id, companyId), isProspect, def.eligible));
    if (!row) return "skipped";
    if (row.queued) return "alreadyQueued";
    if (row.held) {
      if (!def.defer) return "skipped";
      await def.defer(tx, companyId, now);
      return "deferred";
    }
    return (await def.queue(tx, row, now, ctx)) ? "queued" : "skipped";
  });
}

/** Runs one flow over the best `limit` prospects due for it; one transaction per company, a failure recorded as an Issue. */
async function refreshFlow(
  db: Db,
  flow: RefreshFlow,
  def: FlowDef,
  now: Date,
  opts: RefreshOptions,
  logger: Logger,
): Promise<FlowCounts> {
  const alreadyQueued = await countProspects(db, and(def.eligible, def.queued) ?? never);
  const due = and(def.eligible, sql`NOT ${def.queued}`);
  const candidates = await prospects(db, due, def.held)
    .orderBy(...bestFirst)
    .limit(opts.limit);
  const counts: FlowCounts = { queued: 0, alreadyQueued, deferred: 0, skipped: 0, failed: 0 };
  if (opts.dryRun) {
    const held = candidates.filter((c) => c.held).length;
    const waiting = def.defer ? { deferred: held } : { skipped: held };
    return { ...counts, ...waiting, queued: candidates.length - held };
  }
  const issues = issueRecorder(db, logger);
  for (const { id, domain } of candidates) {
    const committed: AfterCommit[] = [];
    const ctx: ApplyContext = { logger, issues, afterCommit: (fn) => committed.push(fn) };
    try {
      const outcome = await queueOne(db, def, id, now, ctx);
      await runAfterCommit(committed, logger, db);
      counts[outcome]++;
      logger.debug({ flow, companyId: id, outcome }, "prospect refreshed");
    } catch (err) {
      counts.failed++;
      await issues.record({
        level: "error",
        source: "api",
        kind: REFRESH_FAILED,
        scope: "flow",
        message: errorMessage(err),
        detail: { domain, flow },
        err,
      });
    }
  }
  return counts;
}

/** Refreshes prospects for each chosen flow at background priority, research only when it is on; fits run last and are deferred to the sweep behind the enrichment, facts and research queued before them. */
export async function refreshProspects(
  db: Db,
  now: Date,
  opts: RefreshOptions,
  logger: Logger = silentLogger,
): Promise<Partial<Record<RefreshFlow, FlowCounts>>> {
  const out: Partial<Record<RefreshFlow, FlowCounts>> = {};
  const { research } = await getLlmSettings(db);
  if (research !== null && opts.flows.includes("research") && !opts.dryRun)
    await recordResearchFailures(db, now);
  for (const flow of REFRESH_FLOWS) {
    if (!opts.flows.includes(flow)) continue;
    const def = flowDef(flow, opts, now, research);
    if (def === null) continue;
    out[flow] = await refreshFlow(db, flow, def, now, opts, logger);
  }
  return out;
}
