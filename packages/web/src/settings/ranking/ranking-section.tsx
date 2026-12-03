import { type UnsavedReporter, useUnsavedForms } from "../../ui/unsaved";
import { FlagCountsList } from "./flag-counts";
import { LlmTaskForm } from "./llm-task-form";
import { ProbablyColdForm } from "./probably-cold-form";
import { SourceWeights } from "./source-weights";
import { WeightsForm } from "./weights-form";

/** Ranking weights, probably-cold days, source weights, the qualify LLM task and flag counts. */
export function RankingSection({ onUnsavedChange }: { onUnsavedChange?: UnsavedReporter } = {}) {
  const markUnsaved = useUnsavedForms(onUnsavedChange);
  return (
    <div className="flex flex-col gap-8">
      <WeightsForm onUnsavedChange={markUnsaved("weights")} />
      <ProbablyColdForm onUnsavedChange={markUnsaved("leads")} />
      <SourceWeights markUnsaved={markUnsaved} />
      <LlmTaskForm markUnsaved={markUnsaved} />
      <FlagCountsList />
    </div>
  );
}
