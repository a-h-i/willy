import type { Logger } from "@willy/shared/log";
import { sql } from "drizzle-orm";
import { companies, reevaluations } from "../db/schema";
import type { Tx } from "../jobs/queue";
import { touch } from "../live/touch";

export interface MarkOptions {
  /** Raises the mark's evidence time to `now`. */
  evidence?: boolean;
  /** Asks the pass to merge facts, posts, contacts and cloud matches. */
  merge?: boolean;
  /** Leaves `fits_at`, so a pass caused only by this mark marks no fit due. */
  holdFits?: boolean;
  logger?: Logger;
}

/** Upserts the marks of the companies that exist in one statement, locking them in domain byte order, the order a source run marks in, so two transactions marking several companies never wait on each other in a cycle. */
async function upsertMarks(
  tx: Tx,
  companyIds: string[],
  now: Date,
  opts: MarkOptions,
): Promise<void> {
  const r = reevaluations;
  const at = sql`${now.toISOString()}::timestamptz`;
  await tx.execute(sql`
    INSERT INTO ${r} (company_id, requested, done, requested_at, evidence_at, merge_at, fits_at)
    SELECT c.id, 1, 0, ${at}, ${opts.evidence ? at : sql`NULL::timestamptz`},
      ${opts.merge ? sql`1` : sql`NULL::bigint`}, ${opts.holdFits ? sql`NULL::bigint` : sql`1`}
    FROM ${companies} c
    JOIN unnest(${`{${companyIds.join(",")}}`}::uuid[]) AS ids(id) ON ids.id = c.id
    ORDER BY c.domain COLLATE "C"
    ON CONFLICT (company_id) DO UPDATE SET
      requested = ${r.requested} + 1,
      requested_at = CASE WHEN ${r.done} = ${r.requested} THEN excluded.requested_at ELSE ${r.requestedAt} END,
      evidence_at = greatest(${r.evidenceAt}, excluded.evidence_at),
      merge_at = ${opts.merge ? sql`${r.requested} + 1` : sql`${r.mergeAt}`},
      fits_at = ${opts.holdFits ? sql`${r.fitsAt}` : sql`${r.requested} + 1`}`);
}

/** Records that the companies' leads, the queue and the pipelines changed with the marks. */
function touchMarks(tx: Tx, companyIds: string[]): void {
  for (const companyId of companyIds) touch(tx, { kind: "lead", companyId });
  touch(tx, { kind: "queue" });
  touch(tx, { kind: "pipelines" });
}

/** Asks for one more re-evaluation pass of the company (see `MarkOptions`); logged at debug to `logger`. */
export async function requestReevaluation(
  tx: Tx,
  companyId: string,
  now: Date,
  opts: MarkOptions = {},
): Promise<void> {
  await upsertMarks(tx, [companyId], now, opts);
  touchMarks(tx, [companyId]);
  opts.logger?.debug(
    {
      companyId,
      evidence: opts.evidence ?? false,
      merge: opts.merge ?? false,
      holdFits: opts.holdFits ?? false,
    },
    "re-evaluation requested",
  );
}

/** Marks each company like `requestReevaluation`, in one statement; an empty list does nothing. */
export async function requestReevaluations(
  tx: Tx,
  companyIds: string[],
  now: Date,
  opts: MarkOptions = {},
): Promise<void> {
  const ids = [...new Set(companyIds)];
  if (ids.length === 0) return;
  await upsertMarks(tx, ids, now, opts);
  touchMarks(tx, ids);
  opts.logger?.debug(
    { companies: ids.length, merge: opts.merge ?? false, holdFits: opts.holdFits ?? false },
    "re-evaluations requested",
  );
}
