import type {
  BasePrompt,
  FitOutputV3,
  FitRating,
  QualifyFitPayload,
  QualifyFitResult,
} from "@willy/shared";
import {
  buildQualifyPrompt,
  dossierRefs,
  fitOutputSchemaV3,
  fitScore,
  normaliseRatings,
  QUALIFY_PROMPT_VERSION,
  qualifyRecipe,
} from "@willy/shared";
import type { LlmProvider } from "../llm/provider";
import type { Handler, Handlers } from "./index";

export function createQualifyFit(
  providers: Record<string, LlmProvider>,
): Handler<QualifyFitPayload, QualifyFitResult> {
  return async (payload, ctx) => {
    const { llm } = ctx;
    if (!llm) throw new Error("lease carried no llm config");
    const provider = Object.hasOwn(providers, llm.provider) ? providers[llm.provider] : undefined;
    if (!provider) throw new Error(`unknown provider ${llm.provider}`);

    const { system, user } = buildQualifyPrompt(payload, llm);
    const output = await provider.generate({
      model: llm.model,
      options: llm.options,
      system,
      prompt: user,
      schema: fitOutputSchemaV3(dossierRefs(payload.dossier), payload.service.targetSignals.length),
      signal: ctx.signal,
    });
    const { rationale, disqualifiers } = output;
    const scored = scoreOf(output);
    const cited = [...rationale, ...disqualifiers, ...(scored.ratings ?? [])].flatMap(
      (c) => c.citations,
    );
    return {
      rationale,
      disqualifiers,
      ...scored,
      citedRefs: [...new Set(cited)],
      provider: llm.provider,
      model: llm.model,
      fragments: llm.fragments,
      promptVersion: QUALIFY_PROMPT_VERSION,
    };
  };
}

/** The score computed from the normalised ratings, or the model's own score when it rated no targets. */
function scoreOf(output: FitOutputV3): { score: number; ratings?: FitRating[] } {
  if (!("ratings" in output)) return { score: output.score };
  const ratings = normaliseRatings(output.ratings);
  return { score: fitScore(ratings.map((r) => r.evidence)), ratings };
}

/** Adds `qualify_fit` to the handlers only when discovery found at least one model. */
export function withQualifyFit(
  handlers: Handlers,
  providers: Record<string, LlmProvider>,
  capabilities: string[],
): Handlers {
  if (!capabilities.some((c) => c.startsWith("llm:"))) return handlers;
  return { ...handlers, qualify_fit: createQualifyFit(providers) };
}

export function basePromptsFor(handlers: Handlers): BasePrompt[] {
  return handlers.qualify_fit ? [qualifyRecipe()] : [];
}
