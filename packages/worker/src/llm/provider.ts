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

export interface JsonRequest {
  model: string;
  options: LlmOptions;
  system: string;
  prompt: string;
  jsonSchema: Record<string, unknown>;
  signal: AbortSignal;
}

export interface LlmProvider {
  name: string;
  listModels(signal: AbortSignal): Promise<string[]>;
  generate<T>(req: GenerateRequest<T>): Promise<T>;
  /** The answer to a request constrained by a JSON Schema, parsed as JSON but not validated; non-JSON throws `LlmOutputError`. */
  generateJson(req: JsonRequest): Promise<unknown>;
}
