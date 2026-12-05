import {
  type AcceptedTrait,
  acceptTraits,
  type Dossier,
  type DossierSignal,
  type LlmOptions,
  type QualifyFitPayload,
  type ResearchUsage,
  researchPrompt,
  signalKey,
  TRAITS_OUTPUT_SCHEMA,
  traitSignals,
  traitsPrompt,
} from "@willy/shared";
import { createCooldowns } from "../cooldowns";
import { DEFAULT_OLLAMA_URL, ollamaProvider } from "../llm/ollama";
import { createOpenAiLimiter, deepseekProvider, openaiProvider } from "../llm/openai";
import type { LlmProvider, ResearchAnswer } from "../llm/provider";
import { runFitCase } from "./fit";

/** The provider the judged bake-off runs on: `deepseek` unless named, keyed from the environment. */
export function judgedProvider(
  name: string | undefined,
  env: Record<string, string | undefined>,
): LlmProvider {
  const provider = name ?? "deepseek";
  if (provider === "ollama") {
    return ollamaProvider({
      baseUrl: env.WILLY_OLLAMA_URL ?? DEFAULT_OLLAMA_URL,
      keepAlive: "10m",
    });
  }
  if (provider === "deepseek") {
    const apiKey = env.WILLY_DEEPSEEK_API_TOKEN?.trim();
    if (!apiKey) throw new Error("WILLY_DEEPSEEK_API_TOKEN is required");
    return deepseekProvider({
      apiKey,
      limiter: createOpenAiLimiter({ rpm: null, rpd: null }, undefined, "llm:deepseek"),
      cooldowns: createCooldowns(),
    });
  }
  if (provider !== "openai") throw new Error("--provider is deepseek, openai or ollama");
  const baseUrl = env.WILLY_OPENAI_BASE_URL?.trim();
  const apiKey = env.WILLY_OPENAI_API_TOKEN?.trim();
  if (!baseUrl) throw new Error("WILLY_OPENAI_BASE_URL is required");
  if (!apiKey) throw new Error("WILLY_OPENAI_API_TOKEN is required");
  return openaiProvider({
    baseUrl,
    apiKey,
    limiter: createOpenAiLimiter({ rpm: null, rpd: null }),
    cooldowns: createCooldowns(),
  });
}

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

export interface ArmFit extends JudgedFit {
  brief?: string;
  sources?: { n: number; url: string }[];
  usage?: ResearchUsage;
}

export interface ArmFile {
  provider: string;
  model: string;
  fits: ArmFit[];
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

/** The case's dossier with the research brief (sources as `w<n>`) and the trait signals appended as `s<n>`. */
export function researchedDossier(
  c: JudgedCase,
  answer: ResearchAnswer,
  traits: AcceptedTrait[],
  at: string,
): Dossier {
  const first = c.dossier.signals.length;
  const added = traitSignals(traits, answer.sources, at).map(
    (s, i) =>
      ({ ...s, ref: `s${first + i + 1}`, key: signalKey(s), firstSeenAt: at }) as DossierSignal,
  );
  return {
    ...c.dossier,
    signals: [...c.dossier.signals, ...added],
    research: {
      brief: answer.text,
      sources: answer.sources.map((w) => ({ ...w, ref: `w${w.n}` })),
    },
  };
}

/** Throws unless both arms ran on one provider and model and each verdict case has a fit entry in both. */
export function assertComparable(verdicts: JudgeVerdict[], baseline: ArmFile, researched: ArmFile) {
  if (baseline.provider !== researched.provider || baseline.model !== researched.model) {
    throw new Error(
      `arms ran on different models: baseline ${baseline.provider}/${baseline.model}, researched ${researched.provider}/${researched.model}`,
    );
  }
  for (const [label, arm] of [
    ["baseline", baseline],
    ["researched", researched],
  ] as const) {
    const have = new Set(arm.fits.map((f) => f.case));
    for (const v of verdicts) {
      if (!have.has(v.case)) throw new Error(`the ${label} arm has no fit for case ${v.case}`);
    }
  }
}

/** The case researched (brief, then traits with thinking off) and fitted on one model; a failed step is a failed fit. */
export async function fitResearchedCase(
  provider: LlmProvider,
  c: JudgedCase,
  cfg: { model: string; researchModel: string; options: LlmOptions; signal: AbortSignal },
): Promise<ArmFit> {
  let dossier: Dossier;
  let extra: Partial<ArmFit>;
  try {
    if (!provider.research) throw new Error(`${provider.name} cannot research`);
    const { name, domain, facts } = c.dossier.company;
    const prompt = researchPrompt({
      name,
      domain,
      facts,
      services: [
        { slug: c.service.name, pitch: c.service.pitch, targetSignals: c.service.targetSignals },
      ],
    });
    const answer = await provider.research({
      model: cfg.researchModel,
      system: prompt.system,
      prompt: prompt.user,
      signal: cfg.signal,
    });
    const text = traitsPrompt(answer.text, answer.sources);
    const output = await provider.generateJson({
      model: cfg.model,
      options: cfg.options,
      system: text.system,
      prompt: text.user,
      jsonSchema: TRAITS_OUTPUT_SCHEMA,
      thinking: false,
      signal: cfg.signal,
    });
    const traits = acceptTraits(output, answer.sources.length);
    dossier = researchedDossier(c, answer, traits, new Date().toISOString());
    extra = {
      brief: answer.text,
      sources: answer.sources.map(({ n, url }) => ({ n, url })),
      usage: answer.usage,
    };
  } catch (e) {
    return {
      case: c.case,
      ok: false,
      error: `research: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  const r = await runFitCase(
    provider,
    {
      companyId: c.case,
      serviceId: c.case,
      domain: c.domain,
      service: c.service,
      dossier,
      v2Score: null,
    },
    { model: cfg.model, options: cfg.options },
    cfg.signal,
  );
  return {
    case: c.case,
    ok: r.ok,
    score: r.score,
    disqualified: r.disqualified,
    error: r.error,
    ...extra,
  };
}
