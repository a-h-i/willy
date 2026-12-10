import { CountsTable } from "./counts-table";
import { RunNow, startsFromClick } from "./run-now";
import { RunsList } from "./runs-list";
import { type RunFilters, usePipeline, usePipelineCounts } from "./use-runs";

/** One pipeline: its version's runs per node, and the runs behind a count. */
export function PipelinePage({ id, filters }: { id: string; filters: RunFilters }) {
  const pipeline = usePipeline(id);
  const counts = usePipelineCounts(id, filters.version);
  if (pipeline.isError || counts.isError) {
    return <p className="m-0 text-danger-text">Could not load the pipeline.</p>;
  }
  if (!pipeline.data || !counts.data) return null;
  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-col gap-1">
          <h1 className="m-0 text-display">{pipeline.data.name}</h1>
          <p className="m-0 text-caption text-ink-muted">{`Version ${counts.data.version}`}</p>
        </div>
        {startsFromClick(pipeline.data.doc) && <RunNow pipelineId={id} />}
      </header>
      <CountsTable pipelineId={id} counts={counts.data} />
      <RunsList
        pipelineId={id}
        filters={{ ...filters, version: filters.version ?? counts.data.version }}
      />
    </div>
  );
}
