import { useQuery, useQueryClient } from "@tanstack/react-query";
import { LIVE, type Pipeline, type PipelinePage } from "@willy/shared";
import { Clock } from "lucide-react";
import type { CSSProperties } from "react";
import { unwrap } from "../api";
import { useClient } from "../client-context";
import { entryTime } from "../format";
import { useLiveApply } from "../live/apply";
import { rememberAsOf } from "../live/as-of";
import { Card } from "../ui/card";
import { etaText } from "./eta";

interface Stage {
  name: string;
  count: number;
  done: number;
  of: number;
  caption: string;
  fill?: string;
}

function stagesOf({ stages: s }: Pipeline): Stage[] {
  return [
    {
      name: "admitted",
      count: s.admitted,
      done: s.admitted,
      of: s.admitted,
      caption: "from the source list",
    },
    {
      name: "enriching",
      count: s.enriching,
      done: s.settled,
      of: s.admitted,
      caption: `${s.settled} of ${s.admitted} done`,
      fill: "var(--status-contacted)",
    },
    {
      name: "settled",
      count: s.settled,
      done: s.settled,
      of: s.admitted,
      caption: "signals complete",
    },
    {
      name: "fitted",
      count: s.fitted,
      done: s.fitted,
      of: s.settled,
      caption: `${s.fitted} of ${s.settled} judged`,
      fill: "var(--status-contacted)",
    },
    {
      name: "leads",
      count: s.ready,
      done: s.ready,
      of: s.admitted,
      caption: "ready so far",
      fill: "var(--accent)",
    },
  ];
}

function etaLine(p: Pipeline) {
  if (p.etaSeconds === null) return "waiting for a worker";
  if (p.etaSeconds === 0) return "waiting for the next sweep";
  return etaText(p.etaSeconds);
}

function StageColumn({ run, stage }: { run: string; stage: Stage }) {
  return (
    <div className="flex min-w-0 flex-[1_1_140px] flex-col gap-2">
      <span className="text-caption text-ink-muted">{stage.name}</span>
      <span className="text-title">{stage.count}</span>
      <progress
        className="stage-bar"
        aria-label={`${run} ${stage.name}`}
        value={stage.done}
        max={Math.max(stage.of, 1)}
        style={stage.fill ? ({ "--stage-fill": stage.fill } as CSSProperties) : undefined}
      />
      <span className="text-caption text-ink-muted">{stage.caption}</span>
    </div>
  );
}

function PipelineCard({ pipeline }: { pipeline: Pipeline }) {
  return (
    <Card className="flex flex-col gap-6">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-2">
          <h3 className="m-0 text-heading">{pipeline.source}</h3>
          <span className="text-caption text-ink-muted">
            {`run started ${entryTime(pipeline.startedAt)}`}
          </span>
        </div>
        <span className="inline-flex items-center gap-2 text-label">
          <Clock aria-hidden size={16} strokeWidth={1.75} />
          {etaLine(pipeline)}
        </span>
      </div>
      <div className="flex flex-wrap items-stretch gap-4">
        {stagesOf(pipeline).map((stage) => (
          <StageColumn key={stage.name} run={pipeline.source} stage={stage} />
        ))}
      </div>
    </Card>
  );
}

/** The companies in flight, one card per source run. */
export function Backlog() {
  const client = useClient();
  const queryClient = useQueryClient();
  useLiveApply([LIVE.pipelines]);
  const pipelines = useQuery({
    queryKey: ["pipelines"],
    queryFn: async () => {
      const res = await client.pipelines.$get({ query: { state: "active" } });
      rememberAsOf(queryClient, ["pipelines"], res);
      return unwrap<PipelinePage>(res);
    },
  });
  const page = pipelines.data;
  return (
    <section aria-labelledby="backlog-title" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h2 id="backlog-title" className="m-0 text-title">
          Backlog
        </h2>
        {page && page.items.length > 0 && (
          <span className="text-caption text-ink-muted">
            {`${page.totals.fitting} companies in new across ${page.totals.activeRuns} source ${page.totals.activeRuns === 1 ? "run" : "runs"}`}
          </span>
        )}
      </div>
      {pipelines.isError && <p className="m-0 text-danger-text">Could not load the backlog.</p>}
      {page?.items.map((p) => (
        <PipelineCard key={p.runId} pipeline={p} />
      ))}
      {page && page.items.length === 0 && (
        <Card>
          <p className="m-0 text-heading">Nothing in flight.</p>
          <p className="m-0 mt-2 text-ink-muted">
            {`${page.totals.fitting} companies still in new.`}
          </p>
        </Card>
      )}
    </section>
  );
}
