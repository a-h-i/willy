import type { Tool } from "@willy/harness";
import type { WorkerConfig } from "../config";
import type { RobotsCache } from "../net/robots";
import type { ToolRunner } from "../tools/ctx";

/** What the tool factories close over; the optional fields are seams for tests. */
export interface PluginDeps {
  config: WorkerConfig;
  fetch?: typeof fetch;
  spacingMs?: number;
  run?: ToolRunner;
  robots?: RobotsCache;
  now?: () => Date;
}

/** Makes one tool, or null when what it needs (a binary, a credential) is missing. */
export type ToolFactory = (deps: PluginDeps) => Tool | null | Promise<Tool | null>;
