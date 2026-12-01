import { type Capability, modelCapability } from "@willy/shared";
import { consoleLogger, type Logger } from "../runner";
import type { LlmProvider } from "./provider";

/** One `llm:<provider>:<model>` capability per model the providers list; an unreachable provider adds none. */
export async function discoverLlm(
  providers: LlmProvider[],
  signal: AbortSignal,
  log: Logger = consoleLogger,
): Promise<Capability[]> {
  const found = await Promise.all(
    providers.map(async (provider) => {
      let models: string[];
      try {
        models = await provider.listModels(signal);
      } catch (err) {
        log.debug(`${provider.name} unreachable: ${err instanceof Error ? err.message : err}`);
        return [];
      }
      return models.flatMap((model) => {
        const cap = modelCapability(provider.name, model);
        if (!cap) log.debug(`skipping ${provider.name} model ${model}: not a valid capability`);
        return cap ? [cap] : [];
      });
    }),
  );
  return found.flat();
}
