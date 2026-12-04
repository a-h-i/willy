import type { ResearchPayload, ResearchResult } from "@willy/shared";
import type { LlmProvider } from "../llm/provider";
import type { Handler } from "./index";

/** The `research` handler: one cited brief from the payload's provider, written with its own web search. */
export function createResearch(
  providers: Record<string, LlmProvider>,
): Handler<ResearchPayload, ResearchResult> {
  return async (payload, ctx) => {
    const { provider: name, model } = payload.model;
    const provider = Object.hasOwn(providers, name) ? providers[name] : undefined;
    if (!provider?.research) throw new Error(`this worker cannot research with ${name}`);
    return provider.research({
      model,
      system: payload.prompt.system,
      prompt: payload.prompt.user,
      signal: ctx.signal,
    });
  };
}
