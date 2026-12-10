import { createCooldowns, type Tool } from "@willy/harness";
import { memoProbe, probeBinary } from "../tools/probe";
import type { PluginDeps, ToolFactory } from "./deps";
import { enrichToolFactories } from "./enrich/tools";
import { factsToolFactories } from "./facts/tools";
import { postsToolFactories } from "./posts/tools";
import { searchToolFactories } from "./search/tools";
import { sourceToolFactories } from "./sources/tools";

export type { PluginDeps, ToolFactory } from "./deps";

const factories: ToolFactory[] = [
  ...sourceToolFactories,
  ...enrichToolFactories,
  ...factsToolFactories,
  ...searchToolFactories,
  ...postsToolFactories,
];

/** The tools this worker can run: every factory whose needs are met. */
export async function willyTools(deps: PluginDeps): Promise<Tool[]> {
  const shared = {
    ...deps,
    probe: memoProbe(deps.probe ?? ((bin) => probeBinary(bin))),
    cooldowns: createCooldowns(),
  };
  const tools = await Promise.all(factories.map((make) => make(shared)));
  return tools.filter((tool): tool is Tool => tool !== null);
}
