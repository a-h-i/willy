import { modelCapability } from "@willy/shared/engine";
import { type Logger, silentLogger } from "../log";
import { QuotaExhausted } from "../quota";
import type { Connector } from "./provider";

/** The connector and its own name for a model a capability stands for. */
export interface ModelOffer {
  connector: Connector;
  model: string;
  /** The offer searches the web first, then answers from what it found. */
  search?: true;
}

export interface LlmProblem {
  provider: string;
  kind: "llm_unreachable" | "no_llm_models" | "llm_key_rejected";
}

/** One `llm:<provider>:<model>` capability per model the connectors list, an `llm:<provider>:<model>:search` beside it for each model that can search, and the connectors that were unreachable or listed no models. */
export async function discoverLlm(
  connectors: Connector[],
  signal: AbortSignal,
  log: Logger = silentLogger,
): Promise<{
  capabilities: string[];
  offers: Map<string, ModelOffer>;
  problems: LlmProblem[];
}> {
  const found = await Promise.all(
    connectors.map(async (connector) => {
      let models: string[];
      let searching: Set<string>;
      try {
        models = await connector.listModels(signal);
        searching = new Set(connector.search ? connector.searchModels?.(models) : []);
      } catch (err) {
        log.debug({ err, provider: connector.name }, "provider unreachable");
        const rejected = err instanceof QuotaExhausted && err.opts.rejectedKey;
        return {
          offers: [],
          problem: rejected ? ("llm_key_rejected" as const) : ("llm_unreachable" as const),
        };
      }
      const offers = models.flatMap((model) => {
        const cap = modelCapability(connector.name, model);
        if (!cap) {
          log.debug({ provider: connector.name, model }, "skipping model: not a valid capability");
          return [];
        }
        return [
          { capability: cap, offer: { connector, model } },
          ...(searching.has(model)
            ? [{ capability: `${cap}:search`, offer: { connector, model, search: true as const } }]
            : []),
        ];
      });
      return {
        offers,
        problem: offers.length === 0 ? ("no_llm_models" as const) : undefined,
      };
    }),
  );
  const offers = found.flatMap((f) => f.offers);
  return {
    capabilities: offers.map((o) => o.capability),
    offers: new Map(offers.map((o) => [o.capability, o.offer])),
    problems: found.flatMap((f, i) =>
      f.problem && connectors[i] ? [{ provider: connectors[i].name, kind: f.problem }] : [],
    ),
  };
}
