import type { StepResult, ToolDeclaration } from "@willy/shared/engine";
import type { Connector, ConnectorFactory } from "../src/connectors/provider";
import type { LaneLimits } from "../src/lanes";
import type { Tool, ToolContext } from "../src/steps/tool";

export const LANE_LIMITS: LaneLimits = {
  deterministic: 10,
  local_llm: 1,
  remote_llm: 2,
  metered_api: 4,
};

export const NO_FINDINGS: StepResult = { findings: [] };

export const declaration = (
  name: string,
  lane: ToolDeclaration["lane"] = "deterministic",
): ToolDeclaration => ({
  name,
  version: "1",
  description: `the ${name} tool`,
  inputSchema: { type: "object" },
  sideEffect: false,
  lane,
});

/** A tool whose run is `run`; by default it returns no findings. */
export const tool = (
  name: string,
  run: Tool["run"] = async () => NO_FINDINGS,
  lane: ToolDeclaration["lane"] = "deterministic",
): Tool => ({ declaration: declaration(name, lane), run });

/** A run that waits for its signal to abort, then reports it through `onAbort`. */
export const untilAborted =
  (onAbort: () => void, before: () => Promise<unknown> = async () => {}): Tool["run"] =>
  async (_input, ctx: ToolContext) => {
    await before();
    await new Promise<void>((resolve) => {
      if (ctx.signal.aborted) resolve();
      ctx.signal.addEventListener("abort", () => resolve());
    }).then(onAbort);
    return NO_FINDINGS;
  };

/** A connector that lists `models` and answers nothing. */
export const fakeConnector = (name: string, models: string[]): Connector => ({
  name,
  listModels: async () => models,
  generateJson: () => Promise.reject(new Error("unused")),
});

export const fakeFactory =
  (name: string, models: string[]): ConnectorFactory =>
  () =>
    fakeConnector(name, models);

type Generate = Connector["generateJson"];

/** A connector that lists `models` and answers each request with `generate`; with `search` every model also searches. */
export const llmFactory =
  (
    name: string,
    models: string[],
    generate: Generate,
    search?: NonNullable<Connector["search"]>,
  ): ConnectorFactory =>
  () => ({
    name,
    listModels: async () => models,
    generateJson: generate,
    ...(search && { searchModels: (listed: string[]) => listed, search }),
  });
