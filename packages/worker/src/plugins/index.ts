import { createCooldowns, type Tool } from "@willy/harness";
import { memoProbe, probeBinary } from "../tools/probe";
import type { LeftOut, PluginDeps, ToolFactory } from "./deps";
import { enrichToolFactories, siteToolFactories } from "./enrich/tools";
import { factsToolFactories } from "./facts/tools";
import { postsToolFactories } from "./posts/tools";
import { searchToolFactories } from "./search/tools";
import { sourceToolFactories } from "./sources/tools";

export type { LeftOut, PluginDeps, ToolFactory } from "./deps";

const factories: ToolFactory[] = [
  ...sourceToolFactories,
  ...enrichToolFactories,
  ...siteToolFactories,
  ...factsToolFactories,
  ...searchToolFactories,
  ...postsToolFactories,
];

/** The tools this worker can run, and those left out with what each is missing. */
export async function loadTools(deps: PluginDeps): Promise<{ tools: Tool[]; leftOut: LeftOut[] }> {
  const shared = {
    ...deps,
    probe: memoProbe(deps.probe ?? ((bin) => probeBinary(bin))),
    cooldowns: createCooldowns(),
  };
  const made = await Promise.all(factories.map((make) => make(shared)));
  return {
    tools: made.filter((one): one is Tool => "declaration" in one),
    leftOut: made.filter((one): one is LeftOut => !("declaration" in one)),
  };
}

/** The tools this worker can run. */
export async function willyTools(deps: PluginDeps): Promise<Tool[]> {
  return (await loadTools(deps)).tools;
}
