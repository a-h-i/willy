import { Link } from "@tanstack/react-router";
import type { NodeStateFilter } from "@willy/shared/engine";
import type { ReactNode } from "react";

/** A link to the runs of one version that have this node in this state. */
export function CountLink({
  pipelineId,
  version,
  nodeId,
  state,
  count,
  className,
  children,
}: {
  pipelineId: string;
  version: number;
  nodeId: string;
  state: NodeStateFilter;
  count: number;
  className: string;
  children: ReactNode;
}) {
  return (
    <Link
      to="/pipelines/$id"
      params={{ id: pipelineId }}
      search={(prev) => ({ ...prev, version, node: nodeId, nodeState: state })}
      aria-label={`${count} ${state} at ${nodeId}`}
      className={className}
    >
      {children}
    </Link>
  );
}
