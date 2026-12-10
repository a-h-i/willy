import { FinalFailure } from "../retry";

/** An LLM step cannot run yet. */
export function runLlmStep(): never {
  throw new FinalFailure("llm steps are not implemented");
}
