import { type UnsavedReporter, useUnsavedForms } from "../../ui/unsaved";
import { ProbablyColdForm } from "./probably-cold-form";

/** The lead settings. */
export function RankingSection({ onUnsavedChange }: { onUnsavedChange?: UnsavedReporter } = {}) {
  const markUnsaved = useUnsavedForms(onUnsavedChange);
  return <ProbablyColdForm onUnsavedChange={markUnsaved("leads")} />;
}
