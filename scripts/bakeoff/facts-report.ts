// Writes facts-report.md from the exported companies, the answer sheet, the frozen search and the facts runs under --out.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  type FactsAnswer,
  type FactsCase,
  scoreTier,
  type TierRun,
  type TierScore,
} from "../../packages/worker/src/bakeoff/facts";
import { parse } from "./args";

const { out } = parse([], []);
const read = async <T>(name: string): Promise<T> =>
  JSON.parse(await Bun.file(join(out, name)).text()) as T;

const companies = await read<FactsCase[]>("facts-companies.json");
const answers = await read<FactsAnswer[]>("facts-answers.json");
const search = existsSync(join(out, "facts-search.json"))
  ? await read<{ credits: number }[]>("facts-search.json")
  : [];
if (answers.length === 0) console.warn("facts-answers.json has no rows: every accuracy is 0");
const runs = await Promise.all(
  readdirSync(join(out, "runs"))
    .filter((f) => f.startsWith("facts-") && f.endsWith(".json"))
    .sort()
    .map((f) => read<TierRun>(join("runs", f))),
);
if (runs.length === 0) throw new Error("no facts runs under runs/");

const KINDS = ["team_size", "headquarters", "founded"] as const;
const pct = (n: number) => `${(n * 100).toFixed(0)}%`;
const mean = (xs: number[]) => (xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length);
/** The right findings divided by the companies the sheet knows, averaged over the kinds. */
const worth = (s: TierScore) => s.correctShare;

const scored = runs.map((run) => ({ run, score: scoreTier(run, answers) }));
const known = (k: string) =>
  answers.filter((a) =>
    k === "team_size"
      ? a.teamSizeBand !== "unknown"
      : k === "headquarters"
        ? a.hqCountry !== null
        : a.foundedYear !== null,
  ).length;
const creditsPerCompany = mean(search.map((e) => e.credits));
const withSiteData = companies.filter((c) => c.hasSiteData !== false).length;

const tokens = (run: TierRun) =>
  mean(run.results.flatMap((r) => (r.promptTokens === undefined ? [] : [r.promptTokens])));
const failed = (run: TierRun) => run.results.filter((r) => !r.ok).length;

const lines: string[] = [
  "# Facts bake-off report",
  "",
  `Companies: ${companies.length} (${withSiteData} with site data; the \`site\` tier runs on those only). Answer sheet knows: team size ${known("team_size")}, headquarters ${known("headquarters")}, founded ${known("founded")}.`,
  `Search: ${search.length} companies, ${creditsPerCompany.toFixed(2)} Tavily credits per company.`,
  "",
  "Correct share is the right findings divided by the companies the sheet knows, averaged over the three kinds; it drives the proposals. `n` differs per run (the `site` tier and companies with nothing to read are left out), so coverage is over each run's own companies.",
  "",
  "Coverage is the share of the run's companies with a finding; accuracy is the share of those the sheet knows that match it (team size by band, country equal, year within one).",
  "",
  "| Run | Tier | Model | n | Failed | Correct share | Team size cov/acc | HQ cov/acc | Founded cov/acc | Quote pass | Prompt tokens/company | Seconds/company | LinkedIn team size |",
  "|---|---|---|---|---|---|---|---|---|---|---|---|---|",
  ...scored.map(({ run, score: s }) => {
    const cell = (k: (typeof KINDS)[number]) => `${pct(s[k].coverage)} / ${pct(s[k].accuracy)}`;
    const quoted = run.tier === "site" || run.tier === "wikidata" ? "n/a" : pct(s.quotePassShare);
    const tok = run.model ? tokens(run).toFixed(0) : "n/a";
    return `| ${run.label} | ${run.tier} | ${run.model ?? "-"} | ${run.results.length} | ${failed(run)} | ${pct(s.correctShare)} | ${KINDS.map(cell).join(" | ")} | ${quoted} | ${tok} | ${s.secondsPerCompany.toFixed(1)} | ${pct(s.linkedinTeamSizeShare)} |`;
  }),
  "",
];

const bestOf = (items: typeof scored) =>
  [...items].sort(
    (a, b) =>
      worth(b.score) - worth(a.score) || a.score.secondsPerCompany - b.score.secondsPerCompany,
  )[0];
const tiers = ["search-remote", "search-local", "wikidata", "site", "pages"] as const;
const best = tiers.flatMap((t) => {
  const b = bestOf(scored.filter((r) => r.run.tier === t));
  return b ? [{ tier: t, worth: worth(b.score), label: b.run.label }] : [];
});
const order = [...best].sort((a, b) => b.worth - a.worth).map((b) => b.tier);
const missing = tiers.filter((t) => !best.some((b) => b.tier === t));

const local = scored.filter(
  (r) => r.run.model && r.run.provider !== "gemini" && r.run.tier !== "site",
);
const byModel = new Map<string, typeof scored>();
for (const r of local)
  byModel.set(r.run.model as string, [...(byModel.get(r.run.model as string) ?? []), r]);
const localBest = [...byModel]
  .map(([model, rs]) => ({
    model,
    worth: mean(rs.map((r) => worth(r.score))),
    seconds: mean(rs.map((r) => r.score.secondsPerCompany)),
  }))
  .sort((a, b) => b.worth - a.worth || a.seconds - b.seconds)[0];
const remote = bestOf(scored.filter((r) => r.run.provider === "gemini"));

lines.push(
  "## Proposal",
  "",
  `- \`FACTS_TIERS\` order (best run per tier by correct share): ${order.map((t) => `\`${t}\``).join(", ")}${missing.length ? `; no run yet for ${missing.map((t) => `\`${t}\``).join(", ")}` : ""}.`,
  `- Default \`facts\` model (best local model over the \`search-local\` and \`pages\` runs): ${localBest ? `\`${localBest.model}\` (${pct(localBest.worth)} correct share, ${localBest.seconds.toFixed(1)} s per company)` : "no local run yet"}.`,
  `- Best Gemini model for the \`facts\` model: ${remote ? `\`${remote.run.model}\` (run ${remote.run.label}, ${pct(worth(remote.score))} correct share)` : "no Gemini run yet"}.`,
  "",
);
await Bun.write(join(out, "facts-report.md"), lines.join("\n"));
console.log(`wrote ${join(out, "facts-report.md")}`);
