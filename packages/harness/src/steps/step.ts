import { StepJobPayloadSchema, type StepResult } from "@willy/shared/engine";
import { FinalFailure } from "../retry";
import { runLlmStep } from "./llm";
import { runToolStep, type Tool, type ToolContext } from "./tool";

/** Runs a `step` job's payload: a tool call or a model call. */
export async function runStep(
  payload: unknown,
  tools: ReadonlyMap<string, Tool>,
  ctx: ToolContext,
): Promise<StepResult> {
  const parsed = StepJobPayloadSchema.safeParse(payload);
  if (!parsed.success) throw new FinalFailure("step payload does not parse");
  const { call } = parsed.data;
  return call.kind === "tool" ? runToolStep(call, tools, ctx) : runLlmStep();
}
