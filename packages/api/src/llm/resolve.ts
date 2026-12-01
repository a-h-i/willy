import {
  type Capability,
  DEFAULT_LLM_OPTIONS,
  type LlmSettings,
  type LlmTask,
  LlmTaskSchema,
  llmTaskRequirement,
  modelCapability,
  type ResolvedLlmTask,
  satisfies,
} from "@willy/shared";
import type { DbOrTx } from "../jobs/queue";
import { getLlmSettings } from "../settings/repo";

export interface LlmTaskContext {
  serviceId: string;
  sectorId?: string;
}

export interface LlmResolver {
  /** The config a job of this task runs with. */
  resolve(task: LlmTask, ctx: LlmTaskContext): ResolvedLlmTask;
  /** The task requirements whose resolved model the offered capabilities provide. */
  servableTasks(offered: Capability[]): Capability[];
}

/** Resolves every task to its global setting. */
export function llmResolver(settings: LlmSettings): LlmResolver {
  return {
    resolve(task) {
      const { provider, model, fragment } = settings[task];
      return {
        provider,
        model,
        fragments: fragment ? [fragment] : [],
        options: { ...DEFAULT_LLM_OPTIONS },
      };
    },
    servableTasks(offered) {
      return LlmTaskSchema.options
        .filter((task) => {
          const { provider, model } = settings[task];
          const capability = modelCapability(provider, model);
          return capability !== null && satisfies([capability], offered);
        })
        .map(llmTaskRequirement);
    },
  };
}

export async function loadLlmResolver(db: DbOrTx): Promise<LlmResolver> {
  return llmResolver(await getLlmSettings(db));
}
