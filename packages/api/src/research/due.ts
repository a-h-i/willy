import {
  type Capability,
  type LlmSettings,
  modelRequirement,
  readsTraits,
  researchRequirement,
  traitsModel,
} from "@willy/shared";
import { and, eq, type SQL, sql } from "drizzle-orm";
import {
  companyResearch,
  flowResults,
  flowRuns,
  jobs,
  leads,
  ruleResults,
  services,
} from "../db/schema";
import { JobValidationError, type Tx } from "../jobs/queue";
import { isProspect } from "../leads/prospect";
import { HIGH_PRIORITY } from "../qualify/enqueue";
import { enrichActive, factsActive } from "../qualify/sweep";
import { getLlmSettings } from "../settings/repo";
import { offeredSql } from "../workers/offered";
import { queueResearch } from "./queue";
import { currentBrief, recordFailure, recordSkip, windowStart } from "./store";
import { queueTraits } from "./traits";

/** How long after a failed attempt research is retried. */
export const RESEARCH_RETRY_MS = 86_400_000;
/** Retries after failures since the company's retry window started. */
export const MAX_RESEARCH_RETRIES = 3;
/** How long a timed-out research waits before it is queued again. */
export const RESEARCH_WAIT_MS = 86_400_000;

export type ResearchDecision =
  | { kind: "queue"; priority: number; holdsFits: boolean }
  | { kind: "traits"; priority: number }
  | { kind: "skip"; reason: "disqualified" | "no_worker" }
  | { kind: "none" };

const NONE: ResearchDecision = { kind: "none" };

const ago = (now: Date, ms: number) =>
  sql`${new Date(now.getTime() - ms).toISOString()}::timestamptz`;

/** The company's latest research attempt as a one-row subquery. */
const latestOf = (companyId: SQL) => sql`(SELECT * FROM ${companyResearch} r
  WHERE r.company_id = ${companyId}
  ORDER BY r.finished_at DESC, r.created_at DESC, r.id DESC LIMIT 1)`;

/** True while a research or traits job of the company is queued or leased. */
export function researchActive(companyId: SQL): SQL {
  return sql`EXISTS (SELECT 1 FROM ${jobs} WHERE ${jobs.companyId} = ${companyId}
    AND ${jobs.type} IN ('research', 'traits') AND ${jobs.status} IN ('queued', 'leased'))`;
}

/** True once the company's facts run has settled and its rules were evaluated on what it found. */
export function researchReady(companyId: SQL, now: Date): SQL {
  return sql`(EXISTS (SELECT 1 FROM ${flowRuns} WHERE ${flowRuns.companyId} = ${companyId})
    AND NOT ${factsActive(companyId, now)} AND NOT ${enrichActive(companyId, now)}
    AND EXISTS (SELECT 1 FROM ${leads} WHERE ${leads.companyId} = ${companyId}
      AND ${leads.rulesEvaluatedAt} IS NOT NULL))`;
}

/** The plain capability of the traits setting's model, or null when traits have none. */
export function traitsRequirement(settings: LlmSettings): Capability | null {
  const model = traitsModel(settings);
  return model && modelRequirement(model.provider, model.model);
}

/** True when the company's latest attempt makes research due: none, an expired brief, a failure due for retry within the limit, or a no-worker skip whose model is now offered and whose wait has passed. */
export function researchDueSql(companyId: SQL, now: Date, capability: Capability | null): SQL {
  const at = sql`${now.toISOString()}::timestamptz`;
  const offered = capability === null ? sql`false` : offeredSql(capability, now);
  return sql`(NOT EXISTS (SELECT 1 FROM ${companyResearch} r0 WHERE r0.company_id = ${companyId})
    OR EXISTS (SELECT 1 FROM ${latestOf(companyId)} l WHERE
      (l.status = 'done' AND l.expires_at <= ${at})
      OR (l.status = 'failed' AND l.finished_at <= ${ago(now, RESEARCH_RETRY_MS)}
        AND (SELECT count(*) FROM ${companyResearch} f
          WHERE f.company_id = ${companyId} AND f.status = 'failed'
            AND f.finished_at > coalesce(${windowStart(companyId)}, '-infinity'::timestamptz)
        ) <= ${MAX_RESEARCH_RETRIES})
      OR (l.status = 'skipped' AND l.reason = 'no_worker' AND ${offered}
        AND (l.job_id IS NULL OR l.finished_at <= ${ago(now, RESEARCH_WAIT_MS)}))))`;
}

/** True when a worker offered the traits model within the day and the company's current, unexpired brief has no traits landed for it and none are running: never queued, or the latest ended without traits a day ago within the retry limit. */
export function traitsDueSql(companyId: SQL, now: Date, capability: Capability | null): SQL {
  if (capability === null) return sql`false`;
  const forBrief = sql`t.type = 'traits' AND t.company_id = ${companyId}
    AND t.payload->>'researchId' = b.id::text`;
  return sql`${offeredSql(capability, now)} AND EXISTS (SELECT 1 FROM (SELECT * FROM ${companyResearch} r
      WHERE r.company_id = ${companyId} AND r.status = 'done'
      ORDER BY r.finished_at DESC, r.created_at DESC, r.id DESC LIMIT 1) b
    WHERE b.expires_at > ${now.toISOString()}::timestamptz
      AND NOT EXISTS (SELECT 1 FROM ${flowResults} fr WHERE fr.company_id = ${companyId}
        AND fr.node = 'traits' AND fr.data->>'researchId' = b.id::text)
      AND NOT EXISTS (SELECT 1 FROM ${jobs} t WHERE ${forBrief} AND t.status IN ('queued', 'leased'))
      AND (NOT EXISTS (SELECT 1 FROM ${jobs} t WHERE ${forBrief})
        OR (EXISTS (SELECT 1 FROM (SELECT t.status, t.updated_at FROM ${jobs} t WHERE ${forBrief}
              ORDER BY t.updated_at DESC LIMIT 1) lt
            WHERE lt.status IN ('failed', 'done') AND lt.updated_at <= ${ago(now, RESEARCH_RETRY_MS)})
          AND (SELECT count(*) FROM ${jobs} t WHERE ${forBrief} AND t.status IN ('failed', 'done'))
            <= ${MAX_RESEARCH_RETRIES})))`;
}

/** True when every active service has a matched disqualify rule that reads no trait. */
async function disqualifiedBeforeResearch(tx: Tx, companyId: string): Promise<boolean | null> {
  const rows = await tx
    .select({ rules: services.rules, matches: ruleResults.matches })
    .from(services)
    .leftJoin(
      ruleResults,
      and(eq(ruleResults.serviceId, services.id), eq(ruleResults.companyId, companyId)),
    )
    .where(eq(services.active, true));
  if (rows.length === 0) return null;
  return rows.every(({ rules, matches }) =>
    (matches ?? []).some((m) => {
      const rule = rules.find((r) => r.id === m.ruleId);
      return m.disqualify && rule !== undefined && !readsTraits(rule);
    }),
  );
}

/** Whether the settled company's research is due now, should be skipped, or its current brief's traits are due; the caller holds the company row lock. */
export async function researchDecision(
  tx: Tx,
  companyId: string,
  now: Date,
  opts: { firstPass: boolean },
): Promise<ResearchDecision> {
  const settings = await getLlmSettings(tx);
  const setting = settings.research;
  if (setting === null) return NONE;
  const capability = researchRequirement(setting);
  const id = sql`${companyId}::uuid`;
  const [row] = await tx.execute<{
    prospect: boolean;
    ready: boolean;
    active: boolean;
    due: boolean;
    traits: boolean;
    disqualifiedSkip: boolean;
    timedOut: boolean;
    offered: boolean;
  }>(sql`SELECT
    EXISTS (SELECT 1 FROM ${leads} WHERE ${leads.companyId} = ${id} AND ${isProspect}) AS prospect,
    ${researchReady(id, now)} AS ready,
    ${researchActive(id)} AS active,
    ${researchDueSql(id, now, capability)} AS due,
    ${traitsDueSql(id, now, traitsRequirement(settings))} AS traits,
    EXISTS (SELECT 1 FROM ${latestOf(id)} l
      WHERE l.status = 'skipped' AND l.reason = 'disqualified') AS "disqualifiedSkip",
    EXISTS (SELECT 1 FROM ${latestOf(id)} l
      WHERE l.status = 'skipped' AND l.reason = 'no_worker' AND l.job_id IS NOT NULL) AS "timedOut",
    ${capability === null ? sql`false` : offeredSql(capability, now)} AS offered`);
  if (!row?.prospect || !row.ready || row.active) return NONE;
  const disqualified = await disqualifiedBeforeResearch(tx, companyId);
  if (disqualified === null) return NONE;
  const priority = opts.firstPass ? HIGH_PRIORITY : 0;
  if (!row.due && !row.disqualifiedSkip) return row.traits ? { kind: "traits", priority } : NONE;
  if (disqualified) return { kind: "skip", reason: "disqualified" };
  if (!row.offered) return { kind: "skip", reason: "no_worker" };
  return { kind: "queue", priority, holdsFits: !row.timedOut };
}

/** Acts on a decision: queues the research or the current brief's traits at `priority`, or records the skip; a research prompt the job refuses is recorded as a failed attempt. Returns whether a job was queued. */
export async function startResearch(
  tx: Tx,
  company: { id: string; domain: string; name: string },
  decision: ResearchDecision,
  now: Date,
  priority = "priority" in decision ? decision.priority : 0,
): Promise<boolean> {
  if (decision.kind === "none") return false;
  if (decision.kind === "traits") {
    const brief = await currentBrief(tx, company.id);
    return brief !== null && queueTraits(tx, company, brief, now, priority);
  }
  const model = (await getLlmSettings(tx)).research;
  if (model === null) return false;
  if (decision.kind === "skip") {
    await recordSkip(tx, company.id, decision.reason, model, now);
    return false;
  }
  try {
    return await queueResearch(tx, company, model, now, priority, decision.holdsFits);
  } catch (err) {
    if (!(err instanceof JobValidationError)) throw err;
    await recordFailure(tx, company.id, `invalid research job: ${err.message}`, model, now);
    return false;
  }
}
