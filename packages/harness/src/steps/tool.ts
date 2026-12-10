import {
  compileJsonSchema,
  type JsonValue,
  type StepResult,
  StepResultSchema,
  type ToolDeclaration,
} from "@willy/shared/engine";
import { FinalFailure } from "../retry";
import { firstIssue } from "./issue";

export interface ToolContext {
  signal: AbortSignal;
  log: (msg: string) => void;
}

/** A tool a harness offers: its declaration and the function that runs a call. */
export interface Tool {
  declaration: ToolDeclaration;
  run(input: JsonValue, ctx: ToolContext): Promise<StepResult>;
}

/** Runs the named tool on the call's input, checked against its declaration, and returns its checked result. */
export async function runToolStep(
  call: { tool: string; input: JsonValue },
  tools: ReadonlyMap<string, Tool>,
  ctx: ToolContext,
): Promise<StepResult> {
  const tool = tools.get(call.tool);
  if (!tool) throw new FinalFailure(`tool ${call.tool} is not offered by this worker`);
  const compiled = compileJsonSchema(tool.declaration.inputSchema);
  if (!compiled.ok) {
    throw new FinalFailure(`tool ${call.tool} input schema cannot be compiled: ${compiled.error}`);
  }
  const input = compiled.schema.safeParse(call.input);
  if (!input.success) {
    throw new FinalFailure(`tool ${call.tool} input refused: ${firstIssue(input.error)}`);
  }
  const result = StepResultSchema.safeParse(await tool.run(call.input, ctx));
  if (!result.success) {
    throw new Error(`tool ${call.tool} result refused: ${firstIssue(result.error)}`);
  }
  return result.data;
}
