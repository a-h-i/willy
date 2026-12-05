// Fits each judged case on one provider: `--arm baseline` or `--arm researched` write their fits, `--arm report` compares them.
// Usage: --arm baseline|researched|report --out <dir> [--provider openai|ollama] [--model <m>] [--research-model <m>]
// Research and traits run on the same model as the fits (--model); --research-model defaults to --model.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_LLM_OPTIONS,
  QUALIFY_PROMPT_VERSION,
  RESEARCH_PROMPT_VERSION,
  type ResearchUsage,
} from "../../packages/shared/src/index";
import { runFitCase } from "../../packages/worker/src/bakeoff/fit";
import {
  type ArmFile,
  type ArmFit,
  assertComparable,
  compareJudged,
  fitResearchedCase,
  type JudgedCase,
  type JudgeVerdict,
} from "../../packages/worker/src/bakeoff/judged";
import { createCooldowns } from "../../packages/worker/src/cooldowns";
import { DEFAULT_OLLAMA_URL, ollamaProvider } from "../../packages/worker/src/llm/ollama";
import { createOpenAiLimiter, openaiProvider } from "../../packages/worker/src/llm/openai";
import type { LlmProvider } from "../../packages/worker/src/llm/provider";
import { parse } from "./args";

const { out, values } = parse(["arm", "provider", "model", "research-model"], ["arm"]);
const arm = values.arm;
if (arm !== "baseline" && arm !== "researched" && arm !== "report")
  throw new Error(
    "--arm is baseline, researched or report; research and traits run on the same model as the fits (--model)",
  );
const providerName = values.provider ?? "openai";
if (providerName !== "openai" && providerName !== "ollama")
  throw new Error("--provider is openai or ollama");
const model = values.model ?? "deepseek-flash";
const researchModel = values["research-model"] ?? model;
const dir = ".scratch/m6/bakeoff/judge";

const readJson = async <T>(path: string): Promise<T> => JSON.parse(await Bun.file(path).text());

if (arm === "report") {
  await report();
} else {
  await runArm(arm);
}

function createProvider(): LlmProvider {
  if (providerName === "ollama") {
    return ollamaProvider({
      baseUrl: process.env.WILLY_OLLAMA_URL ?? DEFAULT_OLLAMA_URL,
      keepAlive: "10m",
    });
  }
  const baseUrl = process.env.WILLY_OPENAI_BASE_URL?.trim();
  const apiKey = process.env.WILLY_OPENAI_API_TOKEN?.trim();
  if (!baseUrl) throw new Error("WILLY_OPENAI_BASE_URL is required");
  if (!apiKey) throw new Error("WILLY_OPENAI_API_TOKEN is required");
  return openaiProvider({
    baseUrl,
    apiKey,
    limiter: createOpenAiLimiter({ rpm: null, rpd: null }),
    cooldowns: createCooldowns(),
  });
}

async function runArm(which: "baseline" | "researched") {
  const provider = createProvider();
  const files = readdirSync(dir)
    .filter((f) => /^case-\d+\.json$/.test(f))
    .sort();
  const signal = new AbortController().signal;
  const fits: ArmFit[] = [];
  for (const file of files) {
    const c = await readJson<JudgedCase>(join(dir, file));
    let fit: ArmFit;
    if (which === "researched") {
      fit = await fitResearchedCase(provider, c, {
        model,
        researchModel,
        options: DEFAULT_LLM_OPTIONS,
        signal,
      });
    } else {
      const r = await runFitCase(
        provider,
        {
          companyId: c.case,
          serviceId: c.case,
          domain: c.domain,
          service: c.service,
          dossier: c.dossier,
          v2Score: null,
        },
        { model, options: DEFAULT_LLM_OPTIONS },
        signal,
      );
      fit = {
        case: c.case,
        ok: r.ok,
        score: r.score,
        disqualified: r.disqualified,
        error: r.error,
      };
    }
    fits.push(fit);
    console.log(`${c.case} ${fit.ok ? `score ${fit.score}` : `failed: ${fit.error}`}`);
  }
  const file = join(out, `judged-${which}.json`);
  const meta =
    which === "researched" ? { researchModel, researchPromptVersion: RESEARCH_PROMPT_VERSION } : {};
  await Bun.write(
    file,
    JSON.stringify(
      { provider: providerName, model, promptVersion: QUALIFY_PROMPT_VERSION, ...meta, fits },
      null,
      2,
    ),
  );
  console.log(`wrote ${file}`);
}

async function report() {
  const verdicts = (
    await Promise.all(
      readdirSync(dir)
        .filter((f) => /^case-\d+-verdict\.json$/.test(f))
        .sort()
        .map((f) => readJson<JudgeVerdict>(join(dir, f))),
    )
  ).map(({ case: c, score, disqualified }) => ({ case: c, score, disqualified }));
  const baseline = await readJson<ArmFile>(join(out, "judged-baseline.json"));
  const researched = await readJson<ArmFile>(join(out, "judged-researched.json"));
  assertComparable(verdicts, baseline, researched);
  const r = compareJudged(verdicts, baseline.fits, researched.fits);
  const usage = researched.fits.flatMap((f) => (f.usage ? [f.usage] : []));
  const sum = (pick: (u: ResearchUsage) => number) => usage.reduce((n, u) => n + pick(u), 0);
  const searches = sum((u) => Object.values(u.serverToolUse).reduce((a, b) => a + b, 0));
  const row = (label: string, s: typeof r.baseline) =>
    `| ${label} | ${s.overScored} | ${s.wrongDisqualified} | ${s.meanSignedError.toFixed(1)} | ${s.failures} |`;
  const lines = [
    "# Judged run",
    "",
    `Compared over ${r.compared} of ${verdicts.length} cases both arms fitted. Over-scored means more than 20 points above the judge.`,
    "",
    "| Arm | Over-scored | Wrongly disqualified | Mean signed error | Failed fits |",
    "|---|---|---|---|---|",
    row("Baseline", r.baseline),
    row("Researched", r.researched),
    "",
    `Verdict: ${r.passes ? "passes" : "does not pass"}`,
    "",
    `Research cost: ${sum((u) => u.promptTokens)} prompt tokens, ${sum((u) => u.completionTokens)} completion tokens, ${searches} server tool calls over ${usage.length} briefs.`,
    "",
  ];
  const file = join(out, "judged-report.md");
  await Bun.write(file, lines.join("\n"));
  console.log(`wrote ${file}`);
}
