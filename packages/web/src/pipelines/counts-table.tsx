import { Link } from "@tanstack/react-router";
import type { NodeStateFilter, PipelineCounts } from "@willy/shared/engine";
import { Card } from "../ui/card";

const STATES: NodeStateFilter[] = [
  "pending",
  "queued",
  "waiting",
  "running",
  "done",
  "skipped",
  "failed",
];
const HEAD = ["Node", "Type", ...STATES];
const CELL = "border-t border-line p-3 align-top first:pl-0";

function CountCell({
  pipelineId,
  version,
  nodeId,
  state,
  count,
  reasons,
}: {
  pipelineId: string;
  version: number;
  nodeId: string;
  state: NodeStateFilter;
  count: number;
  reasons: string[];
}) {
  return (
    <td className={CELL}>
      <div className="flex flex-col gap-1">
        {count === 0 ? (
          <span className="font-mono text-evidence font-medium text-ink-faint">0</span>
        ) : (
          <Link
            to="/pipelines/$id"
            params={{ id: pipelineId }}
            search={(prev) => ({ ...prev, version, node: nodeId, nodeState: state })}
            aria-label={`${count} ${state} at ${nodeId}`}
            className="font-mono text-evidence font-medium text-ink underline decoration-1 underline-offset-2 hover:decoration-2"
          >
            {count}
          </Link>
        )}
        {reasons.map((reason) => (
          <span key={reason} className="max-w-48 break-words text-caption text-ink-muted">
            {reason}
          </span>
        ))}
      </div>
    </td>
  );
}

/** One version's nodes in flow order with the runs in each state; a count links to the runs behind it. */
export function CountsTable({
  pipelineId,
  counts,
}: {
  pipelineId: string;
  counts: PipelineCounts;
}) {
  return (
    <Card className="relative overflow-x-auto" tabIndex={0} aria-label="Runs per node table">
      <table aria-label="Runs per node" className="w-full min-w-160 border-collapse">
        <thead>
          <tr>
            {HEAD.map((name) => (
              <th
                key={name}
                scope="col"
                className="px-3 pb-3 text-left text-caption font-semibold whitespace-nowrap text-ink-muted first:pl-0"
              >
                {name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {counts.nodes.map((node) => (
            <tr key={node.nodeId}>
              <th scope="row" className={`${CELL} text-left font-mono text-evidence font-medium`}>
                {node.nodeId}
              </th>
              <td className={`${CELL} font-mono text-evidence text-ink-muted`}>{node.type}</td>
              {STATES.map((state) => (
                <CountCell
                  key={state}
                  pipelineId={pipelineId}
                  version={counts.version}
                  nodeId={node.nodeId}
                  state={state}
                  count={node.counts[state]}
                  reasons={state === "waiting" ? node.waitReasons : []}
                />
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}
