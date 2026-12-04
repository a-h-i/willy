import type { BriefSource, LlmOptions, ResearchUsage } from "@willy/shared";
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
  /** Sent only by the OpenAI-compatible adapter: `false` switches the model's thinking off; absent leaves the request as it was. */
  thinking?: boolean;
  signal: AbortSignal;
}

export interface ResearchRequest {
  model: string;
  system: string;
  prompt: string;
  signal: AbortSignal;
}

export interface ResearchAnswer {
  text: string;
  sources: BriefSource[];
  usage: ResearchUsage;
  seconds: number;
}

export interface LlmProvider {
  name: string;
  listModels(signal: AbortSignal): Promise<string[]>;
  generate<T>(req: GenerateRequest<T>): Promise<T>;
  /** The answer to a request constrained by a JSON Schema, parsed as JSON but not validated; non-JSON throws `LlmOutputError`. */
  generateJson(req: JsonRequest): Promise<unknown>;
  /** A cited brief written with the provider's own web search; present only on a host that has one. */
  research?(req: ResearchRequest): Promise<ResearchAnswer>;
  /** The listed models that can research on this host. */
  searchModels?(listed: string[]): string[];
}
