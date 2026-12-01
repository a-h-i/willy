import type { BasePrompt, QualifyFitPayload, QualifyFitResult } from "@willy/shared";
import { dossierRefs, fitOutputSchema } from "@willy/shared";
import {
  buildQualifyPrompt,
  QUALIFY_PROMPT_VERSION,
  qualifyBasePrompt,
} from "../llm/prompts/qualify";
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

    const output = await provider.generate({
      model: llm.model,
      options: llm.options,
      ...buildQualifyPrompt(payload, llm),
      schema: fitOutputSchema(dossierRefs(payload.dossier)),
      signal: ctx.signal,
    });
    const cited = [...output.rationale, ...output.disqualifiers].flatMap((c) => c.citations);
    return {
      ...output,
      citedRefs: [...new Set(cited)],
      provider: llm.provider,
      model: llm.model,
      fragments: llm.fragments,
      promptVersion: QUALIFY_PROMPT_VERSION,
    };
  };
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
  return handlers.qualify_fit ? [qualifyBasePrompt()] : [];
}
