import { modelCapability } from "@willy/shared/engine";
import { type Logger, silentLogger } from "../log";
import { QuotaExhausted } from "../quota";
import type { Connector } from "./provider";

export interface LlmProblem {
  provider: string;
  kind: "llm_unreachable" | "no_llm_models" | "llm_key_rejected";
}

/** One `llm:<provider>:<model>` capability per model the connectors list, and the connectors that were unreachable or listed no models. */
export async function discoverLlm(
  connectors: Connector[],
  signal: AbortSignal,
  log: Logger = silentLogger,
): Promise<{ capabilities: string[]; problems: LlmProblem[] }> {
  const found = await Promise.all(
    connectors.map(async (connector) => {
      let models: string[];
      try {
        models = await connector.listModels(signal);
      } catch (err) {
        log.debug({ err, provider: connector.name }, "provider unreachable");
        const rejected = err instanceof QuotaExhausted && err.opts.rejectedKey;
        return {
          capabilities: [],
          problem: rejected ? ("llm_key_rejected" as const) : ("llm_unreachable" as const),
        };
      }
      const capabilities = models.flatMap((model) => {
        const cap = modelCapability(connector.name, model);
        if (!cap) {
          log.debug({ provider: connector.name, model }, "skipping model: not a valid capability");
          return [];
        }
        return [cap];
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
      f.problem && connectors[i] ? [{ provider: connectors[i].name, kind: f.problem }] : [],
    ),
  };
}
