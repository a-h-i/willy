import type { Capability } from "@willy/shared";
import { modelCapability } from "@willy/shared/engine";
import { type Logger, silentLogger } from "@willy/shared/log";
import { QuotaExhausted } from "../quota";
import type { LlmProvider } from "./provider";

export interface LlmProblem {
  provider: string;
  kind: "llm_unreachable" | "no_llm_models" | "llm_key_rejected";
}

/** One `llm:<provider>:<model>` capability per model the providers list, with `:search` beside each model that can research, and the providers that were unreachable or listed no models. */
export async function discoverLlm(
  providers: LlmProvider[],
  signal: AbortSignal,
  log: Logger = silentLogger,
): Promise<{ capabilities: Capability[]; problems: LlmProblem[] }> {
  const found = await Promise.all(
    providers.map(async (provider) => {
      let models: string[];
      try {
        models = await provider.listModels(signal);
      } catch (err) {
        log.debug({ err, provider: provider.name }, "provider unreachable");
        const rejected = err instanceof QuotaExhausted && err.opts.rejectedKey;
        return {
          capabilities: [],
          problem: rejected ? ("llm_key_rejected" as const) : ("llm_unreachable" as const),
        };
      }
      const searching = new Set(provider.searchModels?.(models));
      const capabilities = models.flatMap((model) => {
        const cap = modelCapability(provider.name, model);
        if (!cap)
          log.debug({ provider: provider.name, model }, "skipping model: not a valid capability");
        if (!cap) return [];
        return searching.has(model) ? [cap, `${cap}:search`] : [cap];
      });
      return {
        capabilities,
        problem: capabilities.length === 0 ? ("no_llm_models" as const) : undefined,
      };
    }),
  );
  return {
    capabilities: found.flatMap((f) => f.capabilities),
    problems: found.flatMap((f, i) =>
      f.problem && providers[i] ? [{ provider: providers[i].name, kind: f.problem }] : [],
    ),
  };
}
