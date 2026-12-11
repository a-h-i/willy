import { Link } from "@tanstack/react-router";
import { Workflow } from "lucide-react";
import { relativeTime } from "../format";
import { Card } from "../ui/card";
import { EmptyState } from "../ui/empty-state";
import { RowCard } from "../ui/row-card";
import { ListWell } from "../ui/section";
import { usePipelines } from "./use-runs";

/** Every pipeline with its latest version and how many of its runs are in flight and waiting. */
export function PipelineList() {
  const pipelines = usePipelines();
  if (pipelines.isError) return <p className="m-0 text-danger-text">Could not load pipelines.</p>;
  if (!pipelines.data) return null;
  if (pipelines.data.length === 0) {
    return (
      <Card>
        <EmptyState icon={Workflow} title="No pipelines yet." />
      </Card>
    );
  }
  const now = Date.now();
  return (
    <ListWell label="Pipelines">
      {pipelines.data.map((pipeline) => (
        <RowCard
          key={pipeline.id}
          name={
            <Link
              to="/pipelines/$id"
              params={{ id: pipeline.id }}
              search={{}}
              className="text-ink hover:underline"
            >
              {pipeline.name}
            </Link>
          }
          facts={[
            `version ${pipeline.version}`,
            `saved ${relativeTime(pipeline.updatedAt, now)}`,
            `${pipeline.runs.active} in flight`,
            `${pipeline.runs.waiting} waiting`,
          ]}
        />
      ))}
    </ListWell>
  );
}
