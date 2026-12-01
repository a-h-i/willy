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
