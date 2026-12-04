import type { TraitsPayload, TraitsResult } from "@willy/shared";
import type { LlmProvider } from "../llm/provider";
import type { Handler } from "./index";

/** The `traits` handler: one JSON call over the fenced brief to the payload's provider and model, with its thinking off. */
export function createTraits(
  providers: Record<string, LlmProvider>,
): Handler<TraitsPayload, TraitsResult> {
  return async (payload, ctx) => {
    const { provider: name, model, options } = payload.model;
    const provider = Object.hasOwn(providers, name) ? providers[name] : undefined;
    if (!provider) throw new Error(`this worker has no ${name} provider`);
    const output = await provider.generateJson({
      model,
      options,
      system: payload.prompt.system,
      prompt: payload.prompt.user,
      jsonSchema: payload.schema,
      thinking: false,
      signal: ctx.signal,
    });
    return { output };
  };
}
