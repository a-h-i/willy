import {
  type ClaimedJob,
  compileJsonSchema,
  type StepCall,
  type StepResult,
  StepResultSchema,
} from "@willy/shared/engine";
import type { ModelOffer } from "../connectors/discover";
import type { SearchResult } from "../connectors/provider";
import { FinalFailure } from "../retry";
import { mapFindings } from "./finding-map";
import { firstIssue } from "./issue";

export interface LlmContext {
  /** The connector capability the lease chose. */
  connector: ClaimedJob["connector"];
  offers: ReadonlyMap<string, ModelOffer>;
  now: () => number;
  signal: AbortSignal;
  log: (msg: string) => void;
}

/** The text of a search a model's answer may rest on: what it found and each source's url, title and quote. */
const searchedText = (found: SearchResult) =>
  [found.text, ...found.sources.flatMap((s) => [s.url, s.title ?? "", s.quote ?? ""])].join("\n");

/** The prompt for the answer after a search: the task, what the search found and its numbered sources. */
function answerPrompt(task: string, found: SearchResult): string {
  const sources = found.sources.map((s, i) =>
    [
      `[${i + 1}] ${s.url}`,
      ...(s.title ? [`    title: ${s.title}`] : []),
      ...(s.quote ? [`    quote: ${s.quote}`] : []),
    ].join("\n"),
  );
  return `${task}\n\nWhat a web search found:\n${found.text}\n\nSources:\n${sources.join("\n")}`;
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
  let prompt = call.prompt;
  let found: SearchResult | undefined;
  if (offer.search) {
    if (!offer.connector.search) throw new FinalFailure(`connector ${ctx.connector} cannot search`);
    found = await offer.connector.search({
      model: offer.model,
      system: call.system,
      prompt: call.prompt,
      signal: ctx.signal,
    });
    if (found.sources.length === 0) throw new Error("the search returned no source");
    prompt = answerPrompt(call.prompt, found);
  }
  const answer = await offer.connector.generateJson({
    model: offer.model,
    system: call.system,
    prompt,
    jsonSchema: call.outputSchema,
    temperature: 0,
    signal: ctx.signal,
  });
  const checked = compiled.schema.safeParse(answer);
  if (!checked.success) {
    throw new Error(`model output does not match the output schema: ${firstIssue(checked.error)}`);
  }
  const findings = mapFindings(
    answer,
    call.findingMap,
    new Date(ctx.now()).toISOString(),
    found
      ? { text: `${searchedText(found)}\n${call.prompt}`, sources: found.sources }
      : { text: call.prompt },
    ctx.log,
  );
  const result = StepResultSchema.safeParse({ findings });
  if (!result.success) throw new Error(`step result refused: ${firstIssue(result.error)}`);
  return result.data;
}
