import type { Tool } from "@willy/harness";
import type { PluginDeps, ToolFactory } from "./deps";
import { sourceToolFactories } from "./sources/tools";

export type { PluginDeps, ToolFactory } from "./deps";

const factories: ToolFactory[] = [...sourceToolFactories];

/** The tools this worker can run: every factory whose needs are met. */
export async function willyTools(deps: PluginDeps): Promise<Tool[]> {
  const tools = await Promise.all(factories.map((make) => make(deps)));
  return tools.filter((tool): tool is Tool => tool !== null);
}
