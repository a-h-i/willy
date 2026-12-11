import { useParams } from "@tanstack/react-router";
import { PipelineEditor } from "../pipelines/editor/pipeline-editor";
import { usePipeline } from "../pipelines/use-runs";

/** A new pipeline's editor. */
export function PipelineNewScreen() {
  return <PipelineEditor />;
}

/** The editor of a saved pipeline's latest version, opened once the pipeline is read afresh. */
export function PipelineEditScreen() {
  const { id } = useParams({ strict: false }) as { id: string };
  const pipeline = usePipeline(id);
  if (pipeline.isError && !pipeline.data)
    return <p className="m-0 text-danger-text">Could not load the pipeline.</p>;
  if (!pipeline.data || !pipeline.isFetchedAfterMount) return null;
  return <PipelineEditor key={id} pipeline={pipeline.data} />;
}
