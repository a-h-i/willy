import type { NodeStateFilter, PipelineCounts } from "@willy/shared/engine";
import { Handle, type Node, type NodeProps, Position } from "@xyflow/react";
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

/** What a node card draws: the node, its type's label and ports, and its counts in the version shown. */
export type NodeCardData = {
  nodeId: string;
  label: string;
  inPorts: string[];
  outPorts: string[];
  counts?: PipelineCounts["nodes"][number];
  pipelineId: string;
  version: number;
};

function Counts({ data }: { data: NodeCardData }) {
  const { counts } = data;
  if (!counts) return null;
  const shown = SHOWN.filter((state) => counts.counts[state] > 0);
  if (shown.length === 0) return null;
  return (
    <div className="flex flex-nowrap gap-1">
      {shown.map((state) => {
        const link = (
          <CountLink
            key={state}
            pipelineId={data.pipelineId}
            version={data.version}
            nodeId={data.nodeId}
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
export function NodeCard({ data }: NodeProps<Node<NodeCardData>>) {
  const named = data.outPorts.length > 1;
  return (
    <div className="flex w-64 flex-col gap-2 rounded-md bg-raised px-4 py-3 text-ink shadow-raised ring-1 ring-line">
      {data.inPorts.map((port) => (
        <Handle key={port} type="target" position={Position.Left} id={port} />
      ))}
      <div className="flex min-w-0 flex-col">
        <span className="text-label">{data.label}</span>
        <span className="truncate font-mono text-caption text-ink-muted">{data.nodeId}</span>
      </div>
      <Counts data={data} />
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
