import { z } from "zod";
import { type Capability, CapabilitySchema } from "./capabilities";

export const LlmTaskSettingSchema = z.object({
  provider: z.enum(["ollama"]),
  model: z.string().min(1).max(200),
});
export type LlmTaskSetting = z.infer<typeof LlmTaskSettingSchema>;

export const LlmSettingsSchema = z.object({ qualify: LlmTaskSettingSchema });
export type LlmSettings = z.infer<typeof LlmSettingsSchema>;

export const DEFAULT_LLM_SETTINGS: LlmSettings = {
  qualify: { provider: "ollama", model: "qwen3:32b" },
};

/** The capability a worker offers for a model, or null when it is not a valid capability. */
export function modelCapability(provider: string, model: string): Capability | null {
  const name = model.toLowerCase();
  const tagged = name.includes(":") ? name : `${name}:latest`;
  const cap = `llm:${provider.toLowerCase()}:${tagged}`;
  return CapabilitySchema.safeParse(cap).success ? cap : null;
}

export const LlmTaskSchema = z.enum(["qualify"]);
export type LlmTask = z.infer<typeof LlmTaskSchema>;

/** The capability a queued job of this LLM task requires. */
export function llmTaskRequirement(task: LlmTask): Capability {
  return `llm:${task}`;
}

export const LlmOptionsSchema = z.object({
  temperature: z.number().min(0).max(2),
  numCtx: z.number().int().min(8192).max(262144),
});
export type LlmOptions = z.infer<typeof LlmOptionsSchema>;

export const DEFAULT_LLM_OPTIONS: LlmOptions = { temperature: 0, numCtx: 16384 };

export const ResolvedLlmTaskSchema = z.object({
  provider: z.enum(["ollama"]),
  model: z.string(),
  fragments: z.array(z.string()),
  options: LlmOptionsSchema,
});
export type ResolvedLlmTask = z.infer<typeof ResolvedLlmTaskSchema>;

export const LlmStatusSchema = z.object({
  qualify: z.object({
    model: z.string(),
    queuedFits: z.number().int(),
    offeredBy: z.number().int(),
  }),
});
export type LlmStatus = z.infer<typeof LlmStatusSchema>;
