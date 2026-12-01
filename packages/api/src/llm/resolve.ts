import {
  type BasePrompt,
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
  /** The task requirements a worker can serve: it offers the resolved model and reports the task's base prompt. */
  servableTasks(offered: Capability[], prompts: BasePrompt[]): Capability[];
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
    servableTasks(offered, prompts) {
      return LlmTaskSchema.options
        .filter((task) => {
          const { provider, model } = settings[task];
          const capability = modelCapability(provider, model);
          return (
            capability !== null &&
            satisfies([capability], offered) &&
            prompts.some((p) => p.task === task)
          );
        })
        .map(llmTaskRequirement);
    },
  };
}

export async function loadLlmResolver(db: DbOrTx): Promise<LlmResolver> {
  return llmResolver(await getLlmSettings(db));
}
