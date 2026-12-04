import {
  buildQualifyPrompt,
  type Dossier,
  dossierRefs,
  type FitRating,
  fitOutputSchemaV3,
  fitScore,
  type LlmOptions,
  normaliseRatings,
  type QualifyFitPayload,
  type RatingLevel,
} from "@willy/shared";
import { z } from "zod";
import type { LlmProvider } from "../llm/provider";
import { agreement, spearman } from "./stats";

const PAGE_REF = /^p\d+$/;

export interface FitCase {
  companyId: string;
  serviceId: string;
  domain: string;
  service: QualifyFitPayload["service"];
  dossier: Dossier;
  v2Score: number | null;
}

export interface FitResult {
  caseId: string;
  ok: boolean;
  error?: string;
  score?: number;
  ratings?: RatingLevel[];
  downgraded?: number;
  disqualified?: boolean;
  promptTokens?: number;
  seconds: number;
}

export interface FitRun {
  label: string;
  model: string;
  numCtx: number;
  kvCache: string;
  results: FitResult[];
  loaded: { sizeBytes: number; vramBytes: number } | null;
  peakVramMb: number | null;
}

export interface RunComparison {
  schemaFailures: number;
  downgradedRatings: number;
  readyAgreement: number;
  spearman: number;
  ratingAgreement: number;
  disqualifierAgreement: number;
  promptTokensMax: number;
  secondsPerFit: number;
  gpuShare: number | null;
  peakVramMb: number | null;
}

export const MIN_READY_AGREEMENT = 0.9;
export const MIN_SPEARMAN = 0.8;
export const VRAM_BUDGET_MB = 16_384;

export function caseId(c: Pick<FitCase, "companyId" | "serviceId">): string {
  return `${c.companyId}/${c.serviceId}`;
}

export async function runFitCase(
  provider: LlmProvider,
  c: FitCase,
  llm: { model: string; options: LlmOptions },
  signal: AbortSignal,
): Promise<FitResult> {
  const id = caseId(c);
  const started = performance.now();
  const seconds = () => (performance.now() - started) / 1000;
  const payload: QualifyFitPayload = {
    companyId: c.companyId,
    serviceId: c.serviceId,
    service: c.service,
    dossier: c.dossier,
  };
  try {
    const { system, user } = buildQualifyPrompt(payload, { fragments: [], options: llm.options });
    const schema = fitOutputSchemaV3(dossierRefs(c.dossier), c.service.targetSignals.length);
    const output =
      provider.name === "ollama"
        ? await provider.generate({
            model: llm.model,
            options: llm.options,
            system,
            prompt: user,
            schema,
            signal,
          })
        : schema.parse(
            await provider.generateJson({
              model: llm.model,
              options: llm.options,
              system,
              prompt: user,
              jsonSchema: z.toJSONSchema(schema) as Record<string, unknown>,
              signal,
            }),
          );
    const disqualified = output.disqualifiers.some((d) =>
      d.citations.some((ref) => !PAGE_REF.test(ref)),
    );
    if (!("ratings" in output))
      return { caseId: id, ok: true, score: output.score, disqualified, seconds: seconds() };
    const ratings: FitRating[] = normaliseRatings(output.ratings);
    const levels = ratings.map((r) => r.evidence);
    const downgraded = output.ratings.filter(
      (r, i) => r.evidence !== "none" && ratings[i]?.evidence === "none",
    ).length;
    return {
      caseId: id,
      ok: true,
      score: fitScore(levels),
      ratings: levels,
      downgraded,
      disqualified,
      seconds: seconds(),
    };
  } catch (e) {
    return {
      caseId: id,
      ok: false,
      error: e instanceof Error ? e.message : String(e),
      seconds: seconds(),
    };
  }
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

/** How a run compares with the baseline over the cases both completed. */
export function compareRuns(baseline: FitRun, run: FitRun, cutoff: number): RunComparison {
  const base = new Map(baseline.results.map((r) => [r.caseId, r]));
  const pairs = run.results.flatMap((r) => {
    const b = base.get(r.caseId);
    return r.ok && b?.ok ? [{ b, r }] : [];
  });
  const scores = pairs.filter((p) => p.b.score !== undefined && p.r.score !== undefined);
  const rated = pairs.filter(
    (p) => p.b.ratings && p.r.ratings && p.b.ratings.length === p.r.ratings.length,
  );
  const { loaded } = run;
  return {
    schemaFailures: run.results.filter((r) => !r.ok).length,
    downgradedRatings: run.results.reduce((n, r) => n + (r.downgraded ?? 0), 0),
    readyAgreement: agreement(
      scores.map((p) => (p.b.score ?? 0) >= cutoff),
      scores.map((p) => (p.r.score ?? 0) >= cutoff),
    ),
    spearman: spearman(
      scores.map((p) => p.b.score ?? 0),
      scores.map((p) => p.r.score ?? 0),
    ),
    ratingAgreement: agreement(
      rated.flatMap((p) => p.b.ratings ?? []),
      rated.flatMap((p) => p.r.ratings ?? []),
    ),
    disqualifierAgreement: agreement(
      pairs.map((p) => p.b.disqualified === true),
      pairs.map((p) => p.r.disqualified === true),
    ),
    promptTokensMax: Math.max(0, ...run.results.map((r) => r.promptTokens ?? 0)),
    secondsPerFit: mean(run.results.map((r) => r.seconds)),
    gpuShare: loaded && loaded.sizeBytes > 0 ? loaded.vramBytes / loaded.sizeBytes : null,
    peakVramMb: run.peakVramMb,
  };
}

export type ComparisonRow = RunComparison & { label: string };

/** The lowest peak VRAM among the runs that stay on the GPU and agree with the baseline, and the best of those under 16 GB. */
export function verdict(rows: ComparisonRow[]): {
  lowestVram: string | null;
  under16Gb: string | null;
} {
  const passing = rows.filter(
    (r) =>
      r.gpuShare === 1 &&
      r.peakVramMb !== null &&
      r.readyAgreement >= MIN_READY_AGREEMENT &&
      r.spearman >= MIN_SPEARMAN,
  );
  const byVram = [...passing].sort((a, b) => (a.peakVramMb ?? 0) - (b.peakVramMb ?? 0));
  const under = passing
    .filter((r) => (r.peakVramMb ?? Infinity) < VRAM_BUDGET_MB)
    .sort((a, b) => b.spearman - a.spearman || b.readyAgreement - a.readyAgreement);
  return { lowestVram: byVram[0]?.label ?? null, under16Gb: under[0]?.label ?? null };
}
