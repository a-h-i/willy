import { FlagCountsList } from "./flag-counts";
import { LlmTaskForm } from "./llm-task-form";
import { ProbablyColdForm } from "./probably-cold-form";
import { SourceWeights } from "./source-weights";
import { WeightsForm } from "./weights-form";

/** Ranking weights, probably-cold days, source weights, the qualify LLM task and flag counts. */
export function RankingSection() {
  return (
    <div className="flex flex-col gap-8">
      <WeightsForm />
      <ProbablyColdForm />
      <SourceWeights />
      <LlmTaskForm />
      <FlagCountsList />
    </div>
  );
}
