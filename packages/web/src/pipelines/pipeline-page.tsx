import { Link } from "@tanstack/react-router";
import type { PipelineCounts, PipelineDetail } from "@willy/shared/engine";
import { buttonClass } from "../ui/button";
import { Tabs } from "../ui/tabs";
import { PipelineCanvas } from "./canvas/pipeline-canvas";
import { CountsTable } from "./counts-table";
import { RunNow, startsFromClick } from "./run-now";
import { RunsList } from "./runs-list";
import { type RunFilters, usePipeline, usePipelineCounts, usePipelineVersion } from "./use-runs";

const VERSION_LINK =
  "text-caption text-ink underline decoration-1 underline-offset-2 hover:decoration-2";

/** A link to the pipeline's page at a version, or at its latest when none is given. */
function VersionLink({ id, version, label }: { id: string; version?: number; label: string }) {
  return (
    <Link to="/pipelines/$id" params={{ id }} search={{ version }} className={VERSION_LINK}>
      {label}
    </Link>
  );
}

/** The shown version's graph with its counts: the latest from the pipeline, an older one from its version route. */
function VersionCanvas({ pipeline, counts }: { pipeline: PipelineDetail; counts: PipelineCounts }) {
  const older = counts.version !== pipeline.version;
  const version = usePipelineVersion(pipeline.id, counts.version, older);
  if (older && version.isError) {
    return <p className="m-0 text-danger-text">Could not load this version's graph.</p>;
  }
  const doc = older ? version.data?.doc : pipeline.doc;
  if (!doc) return null;
  return <PipelineCanvas pipelineId={pipeline.id} doc={doc} counts={counts} />;
}

/** One pipeline: its version's runs per node, the other versions with runs in flight, and the runs behind a count. */
export function PipelinePage({ id, filters }: { id: string; filters: RunFilters }) {
  const pipeline = usePipeline(id);
  const counts = usePipelineCounts(id, filters.version);
  if (pipeline.isError || counts.isError) {
    return <p className="m-0 text-danger-text">Could not load the pipeline.</p>;
  }
  if (!pipeline.data || !counts.data) return null;
  const shown = counts.data.version;
  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-col gap-1">
          <h1 className="m-0 text-display">{pipeline.data.name}</h1>
          <p className="m-0 flex flex-wrap gap-x-3 gap-y-1 text-caption text-ink-muted">
            <span>{`Version ${shown}`}</span>
            {shown !== pipeline.data.version && (
              <VersionLink id={id} label={`Latest version (${pipeline.data.version})`} />
            )}
            {counts.data.active
              .filter((a) => a.version !== shown)
              .map((a) => (
                <VersionLink
                  key={a.version}
                  id={id}
                  version={a.version}
                  label={`${a.runs} ${a.runs === 1 ? "run" : "runs"} in flight on version ${a.version}`}
                />
              ))}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link to="/pipelines/$id/edit" params={{ id }} className={buttonClass("default")}>
            Edit
          </Link>
          {startsFromClick(pipeline.data.doc) && <RunNow pipelineId={id} />}
        </div>
      </header>
      <Tabs
        label="Runs per node"
        items={[
          {
            value: "canvas",
            label: "Canvas",
            content: (
              <div className="pt-4">
                <VersionCanvas pipeline={pipeline.data} counts={counts.data} />
              </div>
            ),
          },
          {
            value: "table",
            label: "Table",
            content: (
              <div className="pt-4">
                <CountsTable pipelineId={id} counts={counts.data} />
              </div>
            ),
          },
        ]}
      />
      <RunsList pipelineId={id} filters={{ ...filters, version: filters.version ?? shown }} />
    </div>
  );
}
