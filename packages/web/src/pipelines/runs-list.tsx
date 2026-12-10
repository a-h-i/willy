import { Link } from "@tanstack/react-router";
import { Workflow } from "lucide-react";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { EmptyState } from "../ui/empty-state";
import { ListWell, Section } from "../ui/section";
import { RunRow } from "./run-row";
import { type RunFilters, usePipelineRuns } from "./use-runs";

/** A pipeline's runs, newest first, narrowed to a node in a state when the search names one. */
export function RunsList({ pipelineId, filters }: { pipelineId: string; filters: RunFilters }) {
  const runs = usePipelineRuns(pipelineId, filters);
  const items = runs.data?.pages.flatMap((p) => p.items) ?? [];
  const filtered = filters.node && filters.nodeState;
  return (
    <Section
      title="Runs"
      caption={filtered ? `Runs with ${filters.node} ${filters.nodeState}` : undefined}
      action={
        filtered && (
          <Link
            to="/pipelines/$id"
            params={{ id: pipelineId }}
            search={(prev) => ({ ...prev, node: undefined, nodeState: undefined })}
            className="text-caption text-ink underline underline-offset-2"
          >
            Clear filter
          </Link>
        )
      }
    >
      {runs.isError && <p className="m-0 text-danger-text">Could not load the runs.</p>}
      {runs.data && items.length === 0 && (
        <Card>
          <EmptyState icon={Workflow} title="No runs match." />
        </Card>
      )}
      {items.length > 0 && (
        <ListWell label="Runs">
          {items.map((run) => (
            <RunRow key={run.id} run={run} show="company" />
          ))}
        </ListWell>
      )}
      {runs.hasNextPage && (
        <Button
          variant="pill"
          className="self-center"
          disabled={runs.isFetchingNextPage}
          onClick={() => runs.fetchNextPage()}
        >
          Load more
        </Button>
      )}
    </Section>
  );
}
