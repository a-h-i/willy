import { type ClaimedJob, StepJobPayloadSchema, type StepResult } from "@willy/shared/engine";
import type { ModelOffer } from "../connectors/discover";
import { FinalFailure } from "../retry";
import { runLlmStep } from "./llm";
import { runToolStep, type Tool, type ToolContext } from "./tool";

export interface StepEnv {
  tools: ReadonlyMap<string, Tool>;
  offers: ReadonlyMap<string, ModelOffer>;
  now: () => number;
}

/** Runs a `step` job's payload: a tool call or a model call. */
export async function runStep(
  job: Pick<ClaimedJob, "payload" | "connector">,
  env: StepEnv,
  ctx: ToolContext,
): Promise<StepResult> {
  const parsed = StepJobPayloadSchema.safeParse(job.payload);
  if (!parsed.success) throw new FinalFailure("step payload does not parse");
  const { call } = parsed.data;
  if (call.kind === "tool") return runToolStep(call, env.tools, ctx);
  return runLlmStep(call, {
    connector: job.connector,
    offers: env.offers,
    now: env.now,
    signal: ctx.signal,
    log: ctx.log,
  });
}
