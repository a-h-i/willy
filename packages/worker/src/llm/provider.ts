import type { LlmOptions } from "@willy/shared";
import type { z } from "zod";

/** Output from a model that is not JSON or does not match the requested schema. */
export class LlmOutputError extends Error {}

export interface GenerateRequest<T> {
  model: string;
  options: LlmOptions;
  system: string;
  prompt: string;
  schema: z.ZodType<T>;
  signal: AbortSignal;
}

export interface LlmProvider {
  name: string;
  listModels(signal: AbortSignal): Promise<string[]>;
  generate<T>(req: GenerateRequest<T>): Promise<T>;
}
