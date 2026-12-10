import { renderDocuments } from "@willy/shared";
import type { Handler } from "../handlers";
import type { LlmProvider } from "../llm/provider";
import type { LlmExtractPayload, LlmExtractResult } from "../plugins/step-schemas";

/** The `llm_extract` handler: one JSON call to the payload's provider and model over the rendered documents. */
export function createLlmExtract(
  providers: Record<string, LlmProvider>,
): Handler<LlmExtractPayload, LlmExtractResult> {
  return async (payload, ctx) => {
    const { provider: name, model, options } = payload.model;
    const provider = Object.hasOwn(providers, name) ? providers[name] : undefined;
    if (!provider) throw new Error(`this worker has no ${name} provider`);
    const output = await provider.generateJson({
      model,
      options,
      system: payload.prompt.system,
      prompt: `${payload.prompt.user}\n\n${renderDocuments(payload.documents)}`,
      jsonSchema: payload.schema,
      signal: ctx.signal,
    });
    return { output, provider: name, model };
  };
}
