import type { Cooldowns } from "../cooldowns";
import type { Logger } from "../log";

/** The line before the JSON Schema an answer must match, in the prompt. */
export const JSON_INSTRUCTION = "Answer with one JSON object that matches this JSON Schema:";

/** Output from a model that is not JSON. */
export class LlmOutputError extends Error {
  override name = "LlmOutputError";
}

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

export interface SearchRequest {
  model: string;
  system: string;
  prompt: string;
  signal: AbortSignal;
}

/** A page a search found; `quote` is a passage of it the provider cited. */
export interface SearchSource {
  url: string;
  title?: string;
  quote?: string;
}

export interface SearchResult {
  text: string;
  sources: SearchSource[];
}

export interface Connector {
  name: string;
  listModels(signal: AbortSignal): Promise<string[]>;
  /** The answer to a request constrained by a JSON Schema, parsed as JSON but not validated; non-JSON throws `LlmOutputError`. */
  generateJson(req: JsonRequest): Promise<unknown>;
  /** The listed models that can search the web; absent when the provider has no search. */
  searchModels?(listed: string[]): string[];
  /** An answer researched on the web, with the pages it rests on. */
  search?(req: SearchRequest): Promise<SearchResult>;
}

/** Builds a connector that shares the harness's cooldowns and logger. */
export type ConnectorFactory = (ctx: { cooldowns: Cooldowns; log: Logger }) => Connector;
