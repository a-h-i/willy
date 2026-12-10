import { z } from "zod";
import { numberBetween } from "./numbers";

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
