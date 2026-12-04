import { type UnsavedReporter, useUnsavedForms } from "../../ui/unsaved";
import { FlagCountsList } from "./flag-counts";
import { LlmTaskForm } from "./llm-task-form";
import { ProbablyColdForm } from "./probably-cold-form";
import { WeightsForm } from "./weights-form";

/** Ranking weights, probably-cold days, the qualify LLM task and flag counts. */
export function RankingSection({ onUnsavedChange }: { onUnsavedChange?: UnsavedReporter } = {}) {
  const markUnsaved = useUnsavedForms(onUnsavedChange);
  return (
    <div className="flex flex-col gap-8">
      <WeightsForm onUnsavedChange={markUnsaved("weights")} />
      <ProbablyColdForm onUnsavedChange={markUnsaved("leads")} />
      <LlmTaskForm markUnsaved={markUnsaved} />
      <FlagCountsList />
    </div>
  );
}
