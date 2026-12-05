import { isTraitName, type LeadResearchView } from "@willy/shared";
import { and, desc, eq, inArray } from "drizzle-orm";
import { anyId } from "../db/any-id";
import { companyResearch, jobs, signals } from "../db/schema";
import { groupBy } from "../group-by";
import type { DbOrTx } from "../jobs/queue";
import { BRIEF_DAYS } from "./apply";
import { fitResearch } from "./state";

const DAY_MS = 86_400_000;

type Done = Extract<LeadResearchView, { state: "done" }>;

/** Each company's current brief with the traits read from it, in a fixed number of statements; a company without a brief is absent. */
export async function doneResearch(db: DbOrTx, ids: string[]): Promise<Map<string, Done>> {
  if (ids.length === 0) return new Map();
  const [briefs, traitRows, active] = await Promise.all([
    db
      .selectDistinctOn([companyResearch.companyId])
      .from(companyResearch)
      .where(and(anyId(companyResearch.companyId, ids), eq(companyResearch.status, "done")))
      .orderBy(
        companyResearch.companyId,
        desc(companyResearch.finishedAt),
        desc(companyResearch.createdAt),
        desc(companyResearch.id),
      ),
    db
      .select({ companyId: signals.companyId, value: signals.value, evidence: signals.evidence })
      .from(signals)
      .where(and(anyId(signals.companyId, ids), eq(signals.type, "trait")))
      .orderBy(signals.key),
    db
      .selectDistinct({ companyId: jobs.companyId })
      .from(jobs)
      .where(
        and(
          anyId(jobs.companyId, ids),
          eq(jobs.type, "traits"),
          inArray(jobs.status, ["queued", "leased"]),
        ),
      ),
  ]);
  const traitsBy = groupBy(traitRows, (r) => r.companyId);
  const activeFor = new Set(active.map((r) => r.companyId));
  return new Map(
    briefs.map((brief): [string, Done] => {
      const number = new Map(brief.sources.map((s) => [s.url, s.n]));
      const traits = (traitsBy.get(brief.companyId) ?? []).flatMap((row) => {
        const value = row.value as { trait: string; answer: string; sources: string[] };
        if (!isTraitName(value.trait)) return [];
        const sources = value.sources.flatMap((url) => number.get(url) ?? []);
        return [{ trait: value.trait, answer: value.answer, reason: row.evidence ?? "", sources }];
      });
      const expiresAt =
        brief.expiresAt ?? new Date(brief.finishedAt.getTime() + BRIEF_DAYS * DAY_MS);
      return [
        brief.companyId,
        {
          state: "done",
          provider: brief.provider,
          model: brief.model,
          researchedAt: brief.finishedAt.toISOString(),
          expiresAt: expiresAt.toISOString(),
          brief: brief.brief ?? "",
          sources: brief.sources,
          traits,
          traitsMissing: traits.length === 0 && !activeFor.has(brief.companyId),
        },
      ];
    }),
  );
}

/** The company's research as its lead shows it: the current brief with its traits, or why there is none. */
export async function leadResearch(db: DbOrTx, companyId: string): Promise<LeadResearchView> {
  const done = (await doneResearch(db, [companyId])).get(companyId);
  if (done) return done;
  const { state } = await fitResearch(db, companyId);
  if (state.state === "failed") return { state: "failed", reason: state.reason ?? "failed" };
  if (state.state === "skipped") {
    return {
      state: "skipped",
      reason: state.reason === "no_worker" ? "no_worker" : "disqualified",
    };
  }
  return { state: state.state === "waiting" ? "waiting" : "none" };
}
