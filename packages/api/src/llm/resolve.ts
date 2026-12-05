import {
  type Capability,
  DEFAULT_LLM_OPTIONS,
  type LeaseLlm,
  type LlmSettings,
  type LlmTask,
  LlmTaskSchema,
  llmTaskRequirement,
  modelRequirement,
  QUALIFY_PROMPT_VERSION,
  satisfies,
} from "@willy/shared";
import type { DbOrTx } from "../jobs/queue";
import { getLlmSettings } from "../settings/repo";

export interface LlmResolver {
  /** What a lease of this task runs with on a session offering `offered`, or null when it offers no candidate model. */
  leaseFor(task: LlmTask, offered: Capability[]): LeaseLlm | null;
  /** The task requirements a session offering `offered` can lease. */
  servableTasks(offered: Capability[]): Capability[];
}

/** The setting each LLM task runs on. */
const TASK_SETTING = { qualify: "fit" } as const satisfies Record<LlmTask, keyof LlmSettings>;

/** Resolves every task to its global setting. */
export function llmResolver(settings: LlmSettings): LlmResolver {
  const leaseFor = (task: LlmTask, offered: Capability[]): LeaseLlm | null => {
    const chosen = [settings[TASK_SETTING[task]]].find(({ provider, model }) => {
      const capability = modelRequirement(provider, model);
      return capability !== null && satisfies([capability], offered);
    });
    if (!chosen) return null;
    return {
      provider: chosen.provider,
      model: chosen.model,
      options: { ...DEFAULT_LLM_OPTIONS },
      fragments: chosen.fragment ? [chosen.fragment] : [],
      promptVersion: QUALIFY_PROMPT_VERSION,
    };
  };
  return {
    leaseFor,
    servableTasks: (offered) =>
      LlmTaskSchema.options
        .filter((task) => leaseFor(task, offered) !== null)
        .map(llmTaskRequirement),
  };
}

export async function loadLlmResolver(db: DbOrTx): Promise<LlmResolver> {
  return llmResolver(await getLlmSettings(db));
}
