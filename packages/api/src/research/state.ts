import type { DossierResearch, FitResearch } from "@willy/shared";
import { and, eq, inArray } from "drizzle-orm";
import { jobs } from "../db/schema";
import type { DbOrTx } from "../jobs/queue";
import { getLlmSettings } from "../settings/repo";
import { currentBrief, latestAttempt } from "./store";

const MAX_REASON = 200;

/** The research a fit of the company reads now: its current brief with the sources as `w` refs, or none, with the state a fit records either way; with research on and no brief, `waiting` unless the latest attempt failed or was skipped. */
export async function fitResearch(
  tx: DbOrTx,
  companyId: string,
): Promise<{ dossier: DossierResearch | null; state: FitResearch }> {
  const brief = await currentBrief(tx, companyId);
  if (brief) {
    return {
      dossier: {
        brief: brief.brief ?? "",
        sources: brief.sources.map((s) => ({ ...s, ref: `w${s.n}` })),
      },
      state: {
        state: "done",
        researchId: brief.id,
        provider: brief.provider,
        model: brief.model,
        researchedAt: brief.finishedAt.toISOString(),
      },
    };
  }
  if ((await getLlmSettings(tx)).research === null)
    return { dossier: null, state: { state: "none" } };
  const waiting = { dossier: null, state: { state: "waiting" } } as const;
  const [active] = await tx
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        eq(jobs.companyId, companyId),
        inArray(jobs.type, ["research", "traits"]),
        inArray(jobs.status, ["queued", "leased"]),
      ),
    )
    .limit(1);
  if (active) return waiting;
  const latest = await latestAttempt(tx, companyId);
  if (latest?.status === "failed" || latest?.status === "skipped") {
    const reason = latest.reason?.slice(0, MAX_REASON);
    return { dossier: null, state: { state: latest.status, ...(reason ? { reason } : {}) } };
  }
  return waiting;
}
