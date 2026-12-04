import {
  type Rule,
  type RuleMatchView,
  type RuleMissView,
  type ServiceEvaluationView,
  SignalSchema,
} from "@willy/shared";
import { evaluateRules } from "@willy/shared/cel";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client";
import { companies, services } from "../db/schema";
import { evaluationInputs } from "../rules/evaluate";

/** Scores the company's unflagged signals and facts against unsaved rules, writing nothing; null when the service or company does not exist. */
export async function previewRules(
  db: Db,
  slug: string,
  input: { rules: Rule[]; llmThreshold: number; companyId: string },
  now: Date,
): Promise<ServiceEvaluationView | null> {
  const [service] = await db
    .select({ slug: services.slug, name: services.name })
    .from(services)
    .where(eq(services.slug, slug));
  const [company] = await db
    .select({ id: companies.id })
    .from(companies)
    .where(eq(companies.id, input.companyId));
  if (!service || !company) return null;
  const inputs = await evaluationInputs(db, input.companyId);
  const evaluation = evaluateRules(
    input.rules,
    input.llmThreshold,
    inputs.signals,
    { ...inputs.facts, industries: inputs.industries },
    inputs.completed,
    now,
  );
  const byKey = new Map(inputs.signals.map((s) => [s.key, s]));
  const signalViews = (keys: string[]) =>
    keys.flatMap((key) => {
      const found = byKey.get(key);
      if (!found) return [];
      const firstSeen = found.firstSeenAt ?? found.observedAt;
      return [
        {
          key,
          signal: SignalSchema.parse(found),
          firstSeenAt: new Date(firstSeen).toISOString(),
          flagged: false,
        },
      ];
    });
  const matches: RuleMatchView[] = evaluation.matches.map((m) => ({
    ruleId: m.ruleId,
    label: m.label,
    points: m.points,
    disqualify: m.disqualify,
    rank: m.rank,
    signals: signalViews(m.signalKeys),
    checked: m.checked,
  }));
  const misses: RuleMissView[] = evaluation.misses.map(({ reason, ...rule }) => {
    if (reason.kind === "short")
      return {
        ...rule,
        reason: {
          kind: "short",
          needed: reason.needed,
          found: reason.signalKeys.length,
          signals: signalViews(reason.signalKeys),
        },
      };
    if (reason.kind === "present")
      return { ...rule, reason: { kind: "present", signals: signalViews(reason.signalKeys) } };
    return { ...rule, reason };
  });
  return {
    serviceSlug: service.slug,
    serviceName: service.name,
    score: evaluation.score,
    threshold: input.llmThreshold,
    passed: evaluation.passed,
    disqualified: evaluation.disqualified,
    matches,
    misses,
  };
}
