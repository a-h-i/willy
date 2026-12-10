import {
  type ClaimedJob,
  compileJsonSchema,
  type StepCall,
  type StepResult,
  StepResultSchema,
} from "@willy/shared/engine";
import type { ModelOffer } from "../connectors/discover";
import { FinalFailure } from "../retry";
import { mapFindings } from "./finding-map";
import { firstIssue } from "./issue";

export interface LlmContext {
  /** The connector capability the lease chose. */
  connector: ClaimedJob["connector"];
  offers: ReadonlyMap<string, ModelOffer>;
  now: () => number;
  signal: AbortSignal;
}

/** Asks the leased connector's model, checks its answer against the output schema and maps it to findings. */
export async function runLlmStep(
  call: Extract<StepCall, { kind: "llm" }>,
  ctx: LlmContext,
): Promise<StepResult> {
  const offer = ctx.connector === undefined ? undefined : ctx.offers.get(ctx.connector);
  if (!offer) throw new FinalFailure(`connector ${ctx.connector} is not offered by this worker`);
  const compiled = compileJsonSchema(call.outputSchema);
  if (!compiled.ok) {
    throw new FinalFailure(`output schema cannot be compiled: ${compiled.error}`);
  }
  const answer = await offer.connector.generateJson({
    model: offer.model,
    system: call.system,
    prompt: call.prompt,
    jsonSchema: call.outputSchema,
    temperature: 0,
    signal: ctx.signal,
  });
  const checked = compiled.schema.safeParse(answer);
  if (!checked.success) {
    throw new Error(`model output does not match the output schema: ${firstIssue(checked.error)}`);
  }
  const findings = mapFindings(answer, call.findingMap, new Date(ctx.now()).toISOString());
  const result = StepResultSchema.safeParse({ findings });
  if (!result.success) throw new Error(`step result refused: ${firstIssue(result.error)}`);
  return result.data;
}
