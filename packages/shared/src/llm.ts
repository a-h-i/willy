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
