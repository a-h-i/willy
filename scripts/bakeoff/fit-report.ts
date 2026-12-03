// Writes fit-report.md from the exported fits and the runs under --out.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import {
  type ComparisonRow,
  compareRuns,
  type FitCase,
  type FitRun,
  verdict,
} from "../../packages/worker/src/bakeoff/fit";
import { largestShare, proposeCutoff } from "../../packages/worker/src/bakeoff/stats";
import { parse } from "./args";

const READY_SHARE = 0.3;
const KV_TWIN_TOLERANCE = 0.02;

const { out, values } = parse(["baseline", "cutoff"], ["baseline"]);
const cases = JSON.parse(await Bun.file(join(out, "fits-input.json")).text()) as FitCase[];
const runs = await Promise.all(
  readdirSync(join(out, "runs"))
    .filter((f) => f.endsWith(".json") && !f.startsWith("facts-"))
    .sort()
    .map(async (f) => JSON.parse(await Bun.file(join(out, "runs", f)).text()) as FitRun),
);
const baseline = runs.find((r) => r.label === values.baseline);
if (!baseline) throw new Error(`no run labelled ${values.baseline}`);

const scoresOf = (run: FitRun) =>
  run.results.flatMap((r) => (r.score === undefined ? [] : [r.score]));
const v2Scores = cases.flatMap((c) => (c.v2Score === null ? [] : [c.v2Score]));
const v3Scores = scoresOf(baseline);
const cutoff = values.cutoff ? Number(values.cutoff) : proposeCutoff(v3Scores, READY_SHARE);
if (!Number.isFinite(cutoff)) throw new Error("--cutoff must be a number");

const distribution = (name: string, scores: number[]) => {
  const top = largestShare(scores);
  const counts = new Map<number, number>();
  for (const s of scores) counts.set(s, (counts.get(s) ?? 0) + 1);
  const histogram = [...counts]
    .sort((a, b) => a[0] - b[0])
    .map(([s, n]) => `${s}x${n}`)
    .join(", ");
  const bound = top.share <= 0.4 ? "within" : "over";
  return `- ${name}: ${scores.length} scores; most common ${top.value} at ${(top.share * 100).toFixed(0)}% (${bound} the 40% bound); ${histogram}`;
};

const twin = (run: FitRun) =>
  runs.find(
    (r) => r !== run && r.model === run.model && r.numCtx === run.numCtx && r.kvCache === "f16",
  );

const rows: (ComparisonRow & { run: FitRun })[] = runs.map((run) => ({
  run,
  label: run.label,
  ...compareRuns(baseline, run, cutoff),
}));

const fmt = (n: number | null, digits = 2) => (n === null ? "-" : n.toFixed(digits));
const kvNote = (run: FitRun, peak: number | null) => {
  const f16 = twin(run);
  if (run.kvCache === "f16" || !f16?.peakVramMb || peak === null) return "";
  return Math.abs(peak - f16.peakVramMb) / f16.peakVramMb <= KV_TWIN_TOLERANCE
    ? "not applied on ROCm"
    : "";
};

const table = rows.map(
  (r) =>
    `| ${r.label} | ${r.run.model} | ${r.run.numCtx} | ${r.run.kvCache} | ${r.schemaFailures} | ${r.downgradedRatings} | ${fmt(r.readyAgreement)} | ${fmt(r.spearman)} | ${fmt(r.ratingAgreement)} | ${fmt(r.disqualifierAgreement)} | ${r.promptTokensMax} | ${fmt(r.secondsPerFit, 1)} | ${fmt(r.gpuShare)} | ${fmt(r.peakVramMb, 0)} | ${kvNote(r.run, r.peakVramMb)} |`,
);

const v = verdict(rows);
const report = [
  "# Fit bake-off report",
  "",
  `Baseline: ${baseline.label} (${baseline.model}, numCtx ${baseline.numCtx}, KV ${baseline.kvCache}). Cases: ${cases.length}.`,
  "",
  "## Score distributions",
  "",
  distribution("v2 (stored fits)", v2Scores),
  distribution(`v3 baseline (${baseline.label})`, v3Scores),
  "",
  `Proposed cutoff (about ${READY_SHARE * 100}% of baseline fits ready): ${proposeCutoff(v3Scores, READY_SHARE)}. Cutoff used for the comparison: ${cutoff}.`,
  "",
  "## Runs against the baseline",
  "",
  "| label | model | numCtx | KV | schema failures | downgraded ratings | ready agreement | Spearman | rating agreement | disqualifier agreement | max prompt tokens | s per fit | GPU share | peak VRAM MB | note |",
  "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|",
  ...table,
  "",
  "## Verdict",
  "",
  `Runs fully on the GPU with ready agreement >= 0.9 and Spearman >= 0.8:`,
  `- Lowest peak VRAM: ${v.lowestVram ?? "none"}`,
  `- Best under 16 384 MB: ${v.under16Gb ?? "none"}`,
  "",
].join("\n");

await Bun.write(join(out, "fit-report.md"), report);
console.log(`wrote ${join(out, "fit-report.md")}`);
