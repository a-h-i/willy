import type { Dossier, QualifyFitPayload } from "@willy/shared";

export interface JudgedCase {
  case: string;
  domain: string;
  service: QualifyFitPayload["service"];
  dossier: Dossier;
}

export interface JudgeVerdict {
  case: string;
  score: number;
  disqualified: boolean;
}

export interface JudgedFit {
  case: string;
  ok: boolean;
  score?: number;
  disqualified?: boolean;
  error?: string;
}

export interface JudgedStats {
  overScored: number;
  wrongDisqualified: number;
  meanSignedError: number;
  failures: number;
}

const OVER_SCORE_MARGIN = 20;

const effective = (score: number, disqualified: boolean) => (disqualified ? 0 : score);

function statsOf(
  fits: Map<string, JudgedFit>,
  verdicts: JudgeVerdict[],
  compared: Set<string>,
  failures: number,
): JudgedStats {
  let overScored = 0;
  let wrongDisqualified = 0;
  let errorSum = 0;
  for (const v of verdicts) {
    const f = fits.get(v.case);
    if (!compared.has(v.case) || f?.score === undefined) continue;
    const disqualified = f.disqualified === true;
    const error = effective(f.score, disqualified) - effective(v.score, v.disqualified);
    if (error > OVER_SCORE_MARGIN) overScored++;
    if (disqualified && !v.disqualified) wrongDisqualified++;
    errorSum += error;
  }
  return {
    overScored,
    wrongDisqualified,
    meanSignedError: compared.size ? errorSum / compared.size : 0,
    failures,
  };
}

/** How the researched arm's fits compare with the baseline's against the judges' verdicts, over the cases both arms fitted. */
export function compareJudged(
  verdicts: JudgeVerdict[],
  baseline: JudgedFit[],
  researched: JudgedFit[],
): { baseline: JudgedStats; researched: JudgedStats; compared: number; passes: boolean } {
  const base = new Map(baseline.map((f) => [f.case, f]));
  const res = new Map(researched.map((f) => [f.case, f]));
  const fitted = (f: JudgedFit | undefined) => f?.ok === true && f.score !== undefined;
  const compared = new Set(
    verdicts.filter((v) => fitted(base.get(v.case)) && fitted(res.get(v.case))).map((v) => v.case),
  );
  const b = statsOf(base, verdicts, compared, baseline.filter((f) => !f.ok).length);
  const r = statsOf(res, verdicts, compared, researched.filter((f) => !f.ok).length);
  return {
    baseline: b,
    researched: r,
    compared: compared.size,
    passes:
      r.failures <= b.failures &&
      r.overScored <= b.overScored &&
      r.wrongDisqualified <= b.wrongDisqualified,
  };
}
