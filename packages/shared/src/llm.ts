import { z } from "zod";
import { noNul } from "./accounts";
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

export const LlmOptionsSchema = z.object({
  temperature: numberBetween(0, 2),
  numCtx: numberBetween(8192, 262144, { whole: true }),
});
export type LlmOptions = z.infer<typeof LlmOptionsSchema>;

/** The model an `llm_extract` step runs on, fixed when it is queued. */
export const ExtractModelSchema = z.object({
  provider: LlmProviderNameSchema,
  model: z.string().min(1).max(200),
  options: LlmOptionsSchema,
});
export type ExtractModel = z.infer<typeof ExtractModelSchema>;
