import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { LIVE } from "@willy/shared";
import type {
  NodeStateFilter,
  PipelineCounts,
  PipelineDetail,
  PipelineListItem,
  PipelineRunsPage,
  PipelineVersion,
  RunDetail,
  RunView,
} from "@willy/shared/engine";
import { unwrap } from "../api";
import { useClient } from "../client-context";
import { useLiveApply } from "../live/apply";

/** The search of a pipeline's runs: which version, and which node in which state. */
export interface RunFilters {
  version?: number | undefined;
  node?: string | undefined;
  nodeState?: NodeStateFilter | undefined;
}

/** A company's newest runs. */
export function useEntityRuns(companyId: string) {
  const client = useClient();
  useLiveApply([LIVE.pipelines]);
  return useQuery({
    queryKey: ["runs", "entity", companyId],
    queryFn: async () =>
      unwrap<RunView[]>(
        await client.entities[":type"][":id"].runs.$get({
          param: { type: "company", id: companyId },
          query: {},
        }),
      ),
  });
}

/** One run with its nodes' results; only fetched once `enabled`. */
export function useRun(runId: string, enabled: boolean) {
  const client = useClient();
  useLiveApply([LIVE.pipelines]);
  return useQuery({
    queryKey: ["runs", "one", runId],
    enabled,
    queryFn: async () => unwrap<RunDetail>(await client.runs[":id"].$get({ param: { id: runId } })),
  });
}

/** A pipeline's runs, newest first, a page at a time. */
export function usePipelineRuns(pipelineId: string, filters: RunFilters) {
  const client = useClient();
  useLiveApply([LIVE.pipelines]);
  return useInfiniteQuery({
    queryKey: ["runs", "pipeline", pipelineId, filters],
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: PipelineRunsPage) => last.nextCursor ?? undefined,
    queryFn: async ({ pageParam }) => {
      const query: Record<string, string> = {};
      if (filters.version !== undefined) query.version = String(filters.version);
      if (filters.node) query.node = filters.node;
      if (filters.nodeState) query.nodeState = filters.nodeState;
      if (pageParam) query.cursor = pageParam;
      return unwrap<PipelineRunsPage>(
        await client.pipelines[":id"].runs.$get({ param: { id: pipelineId }, query }),
      );
    },
  });
}

/** Every pipeline with its latest version and its runs in flight. */
export function usePipelines() {
  const client = useClient();
  useLiveApply([LIVE.pipelines]);
  return useQuery({
    queryKey: ["pipelines"],
    queryFn: async () => unwrap<PipelineListItem[]>(await client.pipelines.$get()),
  });
}

/** One version's nodes with their run counts; the latest version when `version` is left out. */
export function usePipelineCounts(pipelineId: string, version: number | undefined) {
  const client = useClient();
  useLiveApply([LIVE.pipelines]);
  return useQuery({
    queryKey: ["pipelines", pipelineId, "counts", version],
    queryFn: async () =>
      unwrap<PipelineCounts>(
        await client.pipelines[":id"].counts.$get({
          param: { id: pipelineId },
          query: version === undefined ? {} : { version: String(version) },
        }),
      ),
  });
}

/** A pipeline with its latest graph. */
export function usePipeline(pipelineId: string) {
  const client = useClient();
  return useQuery({
    queryKey: ["pipelines", pipelineId],
    queryFn: async () =>
      unwrap<PipelineDetail>(await client.pipelines[":id"].$get({ param: { id: pipelineId } })),
  });
}

/** One saved version's graph; a saved version never changes. */
export function usePipelineVersion(pipelineId: string, version: number, enabled: boolean) {
  const client = useClient();
  return useQuery({
    queryKey: ["pipelines", pipelineId, "version", version],
    enabled,
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: async () =>
      unwrap<PipelineVersion>(
        await client.pipelines[":id"].versions[":version"].$get({
          param: { id: pipelineId, version: String(version) },
        }),
      ),
  });
}
