import type { BasePrompt, QualifyFitPayload, QualifyFitResult } from "@willy/shared";
import type { LlmProvider } from "../llm/provider";
import type { Handler, Handlers } from "./index";

/** Sends the lease's model call as it is and returns the model's answer unchecked. */
export function createQualifyFit(
  providers: Record<string, LlmProvider>,
): Handler<QualifyFitPayload, QualifyFitResult> {
  return async (_payload, ctx) => {
    const { llm } = ctx;
    if (!llm) throw new Error("lease carried no llm request");
    const provider = Object.hasOwn(providers, llm.provider) ? providers[llm.provider] : undefined;
    if (!provider) throw new Error(`unknown provider ${llm.provider}`);
    const output = await provider.generateJson({
      model: llm.model,
      options: llm.options,
      system: llm.system,
      prompt: llm.user,
      jsonSchema: llm.jsonSchema,
      signal: ctx.signal,
    });
    return { output };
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

/** The base prompts the worker reports: none, since the API writes the qualify prompt. */
export function basePromptsFor(): BasePrompt[] {
  return [];
}
