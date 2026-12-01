import { type Capability, modelCapability } from "@willy/shared";
import { type Logger, silentLogger } from "@willy/shared/log";
import type { LlmProvider } from "./provider";

/** One `llm:<provider>:<model>` capability per model the providers list; an unreachable provider adds none. */
export async function discoverLlm(
  providers: LlmProvider[],
  signal: AbortSignal,
  log: Logger = silentLogger,
): Promise<Capability[]> {
  const found = await Promise.all(
    providers.map(async (provider) => {
      let models: string[];
      try {
        models = await provider.listModels(signal);
      } catch (err) {
        log.debug({ err, provider: provider.name }, "provider unreachable");
        return [];
      }
      return models.flatMap((model) => {
        const cap = modelCapability(provider.name, model);
        if (!cap)
          log.debug({ provider: provider.name, model }, "skipping model: not a valid capability");
        return cap ? [cap] : [];
      });
    }),
  );
  return found.flat();
}
