import type { NodeStateFilter, PipelineCounts } from "@willy/shared/engine";
import { Handle, type Node, type NodeProps, Position } from "@xyflow/react";
import { AlertCircle } from "lucide-react";
import { Tooltip } from "../../ui/tooltip";
import { CountLink } from "../count-link";

/** The states a card shows, most urgent first; pending is left to the table. */
const SHOWN: NodeStateFilter[] = ["running", "waiting", "failed", "queued", "done", "skipped"];

const CHIP =
  "inline-flex h-6 items-center gap-1 whitespace-nowrap rounded-pill px-2 text-caption font-semibold no-underline ring-1 ring-inset";
const CHIP_COLOUR: Record<NodeStateFilter, string> = {
  running: "text-state-running ring-state-running",
  waiting: "text-state-waiting ring-state-waiting",
  failed: "text-state-failed ring-state-failed",
  done: "text-ink ring-line-strong",
  queued: "text-ink-muted ring-line-strong",
  pending: "text-ink-muted ring-line-strong",
  skipped: "text-ink-muted ring-line-strong",
};

/** What a node card draws: the node, its type's label and ports, its counts in the version shown (when it has runs), its issues and a line of detail. */
export type NodeCardData = {
  nodeId: string;
  label: string;
  inPorts: string[];
  outPorts: string[];
  runs?: { counts?: PipelineCounts["nodes"][number]; pipelineId: string; version: number };
  problems?: number;
  detail?: string;
};

function Counts({ runs, nodeId }: { runs: NonNullable<NodeCardData["runs"]>; nodeId: string }) {
  const { counts } = runs;
  if (!counts) return null;
  const shown = SHOWN.filter((state) => counts.counts[state] > 0);
  if (shown.length === 0) return null;
  return (
    <div className="flex flex-nowrap gap-1">
      {shown.map((state) => {
        const link = (
          <CountLink
            key={state}
            pipelineId={runs.pipelineId}
            version={runs.version}
            nodeId={nodeId}
            state={state}
            count={counts.counts[state]}
            className={`${CHIP} ${CHIP_COLOUR[state]}`}
          >
            {`${counts.counts[state]} ${state}`}
          </CountLink>
        );
        return state === "waiting" && counts.waitReasons.length > 0 ? (
          <Tooltip key={state} label={counts.waitReasons.join("; ")}>
            {link}
          </Tooltip>
        ) : (
          link
        );
      })}
    </div>
  );
}

/** One node on the canvas: its type's label, its id, a handle per port and its nonzero counts. */
export function NodeCard({ data, selected }: NodeProps<Node<NodeCardData>>) {
  const named = data.outPorts.length > 1;
  const ring = data.problems
    ? "ring-2 ring-danger"
    : selected
      ? "ring-2 ring-accent"
      : "ring-1 ring-line";
  return (
    <div
      className={`flex w-64 flex-col gap-2 rounded-md bg-raised px-4 py-3 text-ink shadow-raised ${ring}`}
    >
      {data.inPorts.map((port) => (
        <Handle key={port} type="target" position={Position.Left} id={port} />
      ))}
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col">
          <span className="text-label">{data.label}</span>
          <span className="truncate text-caption text-ink-muted">
            <span className="font-mono">{data.nodeId}</span>
            {data.detail && ` · ${data.detail}`}
          </span>
        </div>
        {data.problems ? (
          <span
            role="img"
            aria-label={`${data.problems} ${data.problems === 1 ? "problem" : "problems"}`}
            className="inline-flex items-center gap-1 rounded-pill bg-danger px-2 text-caption font-semibold text-on-pastel"
          >
            <AlertCircle aria-hidden size={12} /> {data.problems}
          </span>
        ) : null}
      </div>
      {data.runs && <Counts runs={data.runs} nodeId={data.nodeId} />}
      {named ? (
        <div className="-mr-4 flex flex-col items-end gap-2">
          {data.outPorts.map((port) => (
            <div key={port} className="relative pr-4 text-caption text-ink-muted">
              {port}
              <Handle type="source" position={Position.Right} id={port} />
            </div>
          ))}
        </div>
      ) : (
        data.outPorts.map((port) => (
          <Handle key={port} type="source" position={Position.Right} id={port} />
        ))
      )}
    </div>
  );
}
