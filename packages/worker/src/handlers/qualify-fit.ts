import type { QualifyFitPayload, QualifyFitResult } from "@willy/shared";
import { dossierRefs, fitOutputSchema, QUALIFY_PROMPT_VERSION } from "@willy/shared";
import { buildQualifyPrompt } from "../llm/prompts/qualify";
import type { LlmProvider } from "../llm/provider";
import type { Handler, Handlers } from "./index";

export function createQualifyFit(
  providers: Record<string, LlmProvider>,
): Handler<QualifyFitPayload, QualifyFitResult> {
  return async (payload, ctx) => {
    if (payload.promptVersion !== QUALIFY_PROMPT_VERSION) {
      throw new Error(
        `unsupported prompt version ${payload.promptVersion}, this worker runs ${QUALIFY_PROMPT_VERSION}`,
      );
    }
    const provider = Object.hasOwn(providers, payload.provider)
      ? providers[payload.provider]
      : undefined;
    if (!provider) throw new Error(`unknown provider ${payload.provider}`);

    const output = await provider.generate({
      model: payload.model,
      ...buildQualifyPrompt(payload),
      schema: fitOutputSchema(dossierRefs(payload.dossier)),
      signal: ctx.signal,
    });
    const cited = [...output.rationale, ...output.disqualifiers].flatMap((c) => c.citations);
    return {
      ...output,
      citedRefs: [...new Set(cited)],
      model: payload.model,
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
