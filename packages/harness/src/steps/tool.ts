import type { JsonValue, StepResult, ToolDeclaration } from "@willy/shared/engine";
import { FinalFailure } from "../retry";

export interface ToolContext {
  signal: AbortSignal;
  log: (msg: string) => void;
}

/** A tool a harness offers: its declaration and the function that runs a call. */
export interface Tool {
  declaration: ToolDeclaration;
  run(input: JsonValue, ctx: ToolContext): Promise<StepResult>;
}

/** Runs the named tool on the call's input and returns its result. */
export async function runToolStep(
  call: { tool: string; input: JsonValue },
  tools: ReadonlyMap<string, Tool>,
  ctx: ToolContext,
): Promise<StepResult> {
  const tool = tools.get(call.tool);
  if (!tool) throw new FinalFailure(`tool ${call.tool} is not offered by this worker`);
  return tool.run(call.input, ctx);
}
