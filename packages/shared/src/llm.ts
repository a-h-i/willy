import { z } from "zod";
import { noNul } from "./accounts";
import { type Capability, CapabilitySchema } from "./capabilities";
import { numberBetween } from "./numbers";

export const BasePromptSchema = z.object({
  task: z
    .string()
    .regex(/^[a-z0-9_-]+$/)
    .max(50),
  version: z.string().min(1).max(50).check(noNul),
  template: z.string().max(20000).check(noNul),
});
export type BasePrompt = z.infer<typeof BasePromptSchema>;

export const LlmProviderNameSchema = z.enum([
  "ollama",
  "gemini",
  "openai",
  "deepseek",
  "anthropic",
]);
export type LlmProviderName = z.infer<typeof LlmProviderNameSchema>;

/** The capability a worker offers for a model, or null when it is not a valid capability. */
export function modelCapability(provider: string, model: string): Capability | null {
  const kind = provider.toLowerCase();
  if (kind !== "ollama" && (model.includes(":") || model !== model.toLowerCase())) return null;
  const name = model.toLowerCase();
  const tagged = kind === "ollama" && !name.includes(":") ? `${name}:latest` : name;
  const cap = `llm:${kind}:${tagged}`;
  return CapabilitySchema.safeParse(cap).success ? cap : null;
}

export const LlmTaskSchema = z.enum(["qualify"]);
export type LlmTask = z.infer<typeof LlmTaskSchema>;

/** The capability a queued job of this LLM task requires. */
export function llmTaskRequirement(task: LlmTask): Capability {
  return `llm:${task}`;
}

export const LlmOptionsSchema = z.object({
  temperature: numberBetween(0, 2),
  numCtx: numberBetween(8192, 262144, { whole: true }),
});
export type LlmOptions = z.infer<typeof LlmOptionsSchema>;

export const DEFAULT_LLM_OPTIONS: LlmOptions = { temperature: 0, numCtx: 16384 };

/** The model an `llm_extract` step runs on, fixed when it is queued. */
export const ExtractModelSchema = z.object({
  provider: LlmProviderNameSchema,
  model: z.string().min(1).max(200),
  options: LlmOptionsSchema,
});
export type ExtractModel = z.infer<typeof ExtractModelSchema>;

/** The model call a leased job hands the worker to send as it is. */
export const LlmRequestSchema = z.object({
  provider: LlmProviderNameSchema,
  model: z.string(),
  options: LlmOptionsSchema,
  system: z.string(),
  user: z.string(),
  jsonSchema: z.record(z.string(), z.unknown()),
});
export type LlmRequest = z.infer<typeof LlmRequestSchema>;
