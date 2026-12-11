import { Workflow } from "lucide-react";
import { RunRow } from "../pipelines/run-row";
import { useEntityRuns } from "../pipelines/use-runs";
import { Card } from "../ui/card";
import { EmptyState } from "../ui/empty-state";
import { ListWell, Section } from "../ui/section";

/** The pipeline runs on a company, newest first, each expandable into its nodes' results. */
export function PipelineRuns({ companyId }: { companyId: string }) {
  const runs = useEntityRuns(companyId);
  return (
    <Section title="Pipeline runs">
      {runs.isError && <p className="m-0 text-danger-text">Could not load the runs.</p>}
      {runs.data && runs.data.length === 0 && (
        <Card>
          <EmptyState
            icon={Workflow}
            title="No pipeline has run on this company yet."
            hint="Runs started by a pipeline show here with what each step found."
          />
        </Card>
      )}
      {runs.data && runs.data.length > 0 && (
        <ListWell label="Pipeline runs">
          {runs.data.map((run) => (
            <RunRow key={run.id} run={run} show="pipeline" />
          ))}
        </ListWell>
      )}
    </Section>
  );
}
