import type { Cooldowns, Tool } from "@willy/harness";
import type { WorkerConfig } from "../config";
import type { RobotsCache } from "../net/robots";
import type { ToolRunner } from "../tools/ctx";
import type { Probe } from "../tools/probe";
import type { HostDeps } from "./enrich/common";
import type { DnsDeps } from "./enrich/dns";

/** What the tool factories close over; the optional fields are seams for tests. */
export interface PluginDeps {
  config: WorkerConfig;
  fetch?: typeof fetch;
  spacingMs?: number;
  run?: ToolRunner;
  robots?: RobotsCache;
  now?: () => Date;
  probe?: Probe;
  dns?: DnsDeps;
  host?: HostDeps;
}

/** The deps as the factories get them: one binary probe and one set of cooldowns for all tools. */
export interface FactoryDeps extends PluginDeps {
  probe: Probe;
  cooldowns: Cooldowns;
}

/** A tool a factory did not make, and what it is missing (binaries, a credential). */
export interface LeftOut {
  name: string;
  needs: string;
}

/** Makes one tool, or says what it is missing. */
export type ToolFactory = (deps: FactoryDeps) => Tool | LeftOut | Promise<Tool | LeftOut>;
