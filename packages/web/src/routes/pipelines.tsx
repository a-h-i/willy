import { useParams, useSearch } from "@tanstack/react-router";
import { PipelineList } from "../pipelines/pipeline-list";
import { PipelinePage } from "../pipelines/pipeline-page";
import { parsePipelineSearch } from "../pipelines/search";

/** Every pipeline and how many of its runs are in flight. */
export function PipelinesScreen() {
  return (
    <div className="flex flex-col gap-8">
      <h1 className="m-0 text-display">Pipelines</h1>
      <PipelineList />
    </div>
  );
}

/** One pipeline's runs per node and the runs behind a count. */
export function PipelineScreen() {
  const { id } = useParams({ strict: false }) as { id: string };
  const filters = useSearch({ strict: false, select: parsePipelineSearch });
  return <PipelinePage key={id} id={id} filters={filters} />;
}
