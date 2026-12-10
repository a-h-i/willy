import type { Cooldowns } from "../cooldowns";
import type { Logger } from "../log";

/** The line before the JSON Schema an answer must match, in the prompt. */
export const JSON_INSTRUCTION = "Answer with one JSON object that matches this JSON Schema:";

/** Output from a model that is not JSON. */
export class LlmOutputError extends Error {}

export interface JsonRequest {
  model: string;
  system: string;
  prompt: string;
  jsonSchema: Record<string, unknown>;
  /** Defaults to 0. */
  temperature?: number;
  /** `false` asks the provider to turn the model's thinking off or down; absent leaves the model's default. */
  thinking?: boolean;
  signal: AbortSignal;
}

export interface Connector {
  name: string;
  listModels(signal: AbortSignal): Promise<string[]>;
  /** The answer to a request constrained by a JSON Schema, parsed as JSON but not validated; non-JSON throws `LlmOutputError`. */
  generateJson(req: JsonRequest): Promise<unknown>;
}

/** Builds a connector that shares the harness's cooldowns and logger. */
export type ConnectorFactory = (ctx: { cooldowns: Cooldowns; log: Logger }) => Connector;
