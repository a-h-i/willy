import { type PipelineDoc, PipelineDocSchema } from "../engine/pipeline";
import { NODE_TYPES } from "./catalogue";

type Edge = PipelineDoc["edges"][number];

/** Why `edge` may not be added to `doc`, or null: graph and port rules only, never a node's config. */
export function edgeIssue(doc: PipelineDoc, edge: Edge): string | null {
  const from = doc.nodes.find((n) => n.id === edge.from.node);
  const to = doc.nodes.find((n) => n.id === edge.to.node);
  if (!from || !to) return "Both ends must be nodes of this pipeline.";
  const target = NODE_TYPES.get(to.type);
  if (target && target.inPorts.length === 0) return `${to.id} starts runs and takes no edge in.`;
  if (target && !target.inPorts.includes(edge.to.port)) {
    return `${to.id} has no in port ${edge.to.port}.`;
  }
  const source = NODE_TYPES.get(from.type);
  if (source && !source.outPorts(from.config).includes(edge.from.port)) {
    return `${from.id} has no out port ${edge.from.port}.`;
  }
  if (from.id === to.id) return "This edge would close a loop.";
  const same = (e: Edge) =>
    e.from.node === edge.from.node &&
    e.from.port === edge.from.port &&
    e.to.node === edge.to.node &&
    e.to.port === edge.to.port;
  if (doc.edges.some(same)) return "These two ports are already connected.";
  // The cycle check names whichever back edge it meets first, so compare the graph with and without this edge.
  const loops = (edges: Edge[]) =>
    PipelineDocSchema.safeParse({ ...doc, edges }).error?.issues.some(
      (i) => i.message === "edge closes a cycle",
    ) ?? false;
  if (!loops(doc.edges) && loops([...doc.edges, edge])) return "This edge would close a loop.";
  return null;
}
