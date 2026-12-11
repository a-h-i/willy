import type { PipelineDoc } from "@willy/shared/engine";
import { NODE_TYPES } from "@willy/shared/nodes";

/** A node's ports: its type's, plus any an edge uses that its type does not name (an unknown type). */
export function portsOf(doc: PipelineDoc, node: PipelineDoc["nodes"][number]) {
  const def = NODE_TYPES.get(node.type);
  const used = (end: "from" | "to") =>
    doc.edges.filter((e) => e[end].node === node.id).map((e) => e[end].port);
  const merge = (declared: string[], extra: string[]) => [...new Set([...declared, ...extra])];
  return {
    label: def?.label ?? node.type,
    inPorts: merge(def?.inPorts ?? [], used("to")),
    outPorts: merge(def?.outPorts(node.config) ?? [], used("from")),
  };
}
