import {
  type FitValue,
  FitValueSchema,
  type RankWeights,
  type ReadinessDetail,
  ServiceSlugSchema,
} from "@willy/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { evidence, pipelines, pipelineVersions, readiness, services } from "../../db/schema";
import { type NodeContext, type NodeResult, registerNodeType } from "../../engine";
import type { Tx } from "../../jobs/queue";
import { touchLead } from "../../leads/lifecycle";
import { RankOutcomeSchema, type ServiceScore } from "./rank";

const ConfigSchema = z.object({
  services: z.union([z.literal("all"), z.array(ServiceSlugSchema).min(1).max(50)]),
});
type Config = z.infer<typeof ConfigSchema>;

/** A service's score with the weights of the rank that computed it. */
interface Ranked {
  weights: RankWeights;
  score: ServiceScore;
}

/** Every service score of the upstream ranks that ran, by service; throws when two ranks score one service. */
function rankedServices(results: Record<string, NodeResult>): Map<string, Ranked> {
  const ranked = new Map<string, Ranked>();
  for (const result of Object.values(results)) {
    if (result.type !== "rank" || result.outcome === null) continue;
    const { weights, services: scores } = RankOutcomeSchema.parse(result.outcome);
    for (const score of scores) {
      if (ranked.has(score.service)) throw new Error(`two ranks score ${score.service}`);
      ranked.set(score.service, { weights, score });
    }
  }
  return ranked;
}

/** The refs a fit cites, in the order they first appear. */
function citedRefs(fit: FitValue): string[] {
  const refs = [
    ...fit.rationale.flatMap((c) => c.citations),
    ...fit.disqualifiers.flatMap((c) => c.citations),
    ...Object.values(fit.ratings ?? {}).flatMap((r) => r.citations),
  ];
  return [...new Set(refs)];
}

/** Each ref's evidence id among the company's evidence, the oldest match. */
async function resolveRefs(
  tx: Tx,
  companyId: string,
  refs: string[],
): Promise<Map<string, string>> {
  if (refs.length === 0) return new Map();
  const ref = sql<string>`left(replace(${evidence.id}::text, '-', ''), 12)`;
  const rows = await tx
    .selectDistinctOn([ref], { ref, id: evidence.id })
    .from(evidence)
    .where(
      and(eq(evidence.entityType, "company"), eq(evidence.entityId, companyId), inArray(ref, refs)),
    )
    .orderBy(ref, evidence.createdAt, evidence.id);
  return new Map(rows.map((row) => [row.ref, row.id]));
}

async function pipelineOf(ctx: NodeContext<Config>): Promise<ReadinessDetail["pipeline"]> {
  const [row] = await ctx.tx
    .select({ id: pipelines.id, name: pipelines.name, version: pipelineVersions.version })
    .from(pipelineVersions)
    .innerJoin(pipelines, eq(pipelines.id, pipelineVersions.pipelineId))
    .where(eq(pipelineVersions.id, ctx.run.versionId));
  if (!row) throw new Error("the run's pipeline version is gone");
  return row;
}

/** Inserts a readiness row per upstream service score whose service is active and selected, and touches the lead. */
async function writeReadiness(ctx: NodeContext<Config>) {
  if (ctx.entity?.type !== "company") throw new Error("a run without a company has no readiness");
  const companyId = ctx.entity.id;
  const results = await ctx.results();
  const ranked = rankedServices(results);
  const selected = ctx.node.config.services;
  const active = await ctx.tx
    .select({
      id: services.id,
      slug: services.slug,
      targetSignals: services.targetSignals,
      disqualifiers: services.disqualifiers,
    })
    .from(services)
    .where(eq(services.active, true));
  const targets = active.flatMap(({ id, slug, targetSignals, disqualifiers }) => {
    const entry = ranked.get(slug);
    const wanted = selected === "all" || selected.includes(slug);
    return entry && wanted
      ? [{ serviceId: id, judged: { targetSignals, disqualifiers }, ...entry }]
      : [];
  });
  if (targets.length === 0) return { ports: ["out"] };
  const fitsById = new Map(
    Object.values(results)
      .flatMap((r) => r.findings)
      .map((f) => [f.evidenceId, f.value]),
  );
  const fitOf = (score: ServiceScore): FitValue | null => {
    if (!score.fitEvidenceId) return null;
    const parsed = FitValueSchema.safeParse(fitsById.get(score.fitEvidenceId));
    return parsed.success ? parsed.data : null;
  };
  const fits = new Map(targets.map((t) => [t.score.service, fitOf(t.score)]));
  const refs = [...new Set([...fits.values()].flatMap((fit) => (fit ? citedRefs(fit) : [])))];
  const resolved = await resolveRefs(ctx.tx, companyId, refs);
  const pipeline = await pipelineOf(ctx);
  await ctx.tx.insert(readiness).values(
    targets.map(({ serviceId, judged, weights, score }) => {
      const fit = fits.get(score.service) ?? null;
      const detail: ReadinessDetail = {
        pipeline,
        weights,
        fitScore: score.fitScore,
        rulePoints: score.rulePoints,
        hits: score.hits,
        fit,
        citations: (fit ? citedRefs(fit) : []).map((ref) => ({
          ref,
          evidenceId: resolved.get(ref) ?? null,
        })),
        service: judged,
      };
      return {
        companyId,
        serviceId,
        score: score.score,
        disqualified: score.disqualified,
        runId: ctx.run.id,
        nodeId: ctx.node.id,
        detail,
        createdAt: ctx.now,
      };
    }),
  );
  touchLead(ctx.tx, companyId);
  return { ports: ["out"] };
}

registerNodeType(
  {
    type: "readiness",
    label: "Readiness",
    configSchema: ConfigSchema,
    inPorts: ["in"],
    outPorts: () => ["out"],
    execution: "inline",
  },
  writeReadiness,
);
