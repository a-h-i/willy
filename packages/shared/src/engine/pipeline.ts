import { z } from "zod";
import { JsonValueSchema } from "./findings";

const MAX_NODES = 200;
const MAX_EDGES = 1000;

export const NodeIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,64}$/, "must be 1-64 letters, digits, _ or -");
export const PortSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,31}$/, "must be a lower-case port name");
const NodeTypeNameSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_.-]{0,63}$/, "must be a lower-case node type name");

/** A kind of node: its config, its ports and where it runs (`wait` holds until a decision); slices register their own. */
export interface NodeTypeDefinition<C = unknown> {
  type: string;
  label: string;
  configSchema: z.ZodType<C>;
  inPorts: string[];
  outPorts(config: C): string[];
  execution: "inline" | "step" | "trigger" | "wait";
}

const EndpointSchema = z.object({ node: NodeIdSchema, port: PortSchema });

const PipelineShapeSchema = z.object({
  nodes: z
    .array(
      z.object({
        id: NodeIdSchema,
        type: NodeTypeNameSchema,
        config: JsonValueSchema,
        position: z.object({ x: z.number(), y: z.number() }).optional(),
      }),
    )
    .max(MAX_NODES),
  edges: z.array(z.object({ from: EndpointSchema, to: EndpointSchema })).max(MAX_EDGES),
});
type PipelineShape = z.infer<typeof PipelineShapeSchema>;

const overCap = (doc: PipelineShape) =>
  doc.nodes.length > MAX_NODES || doc.edges.length > MAX_EDGES;

/** The index of the first edge found that closes a cycle, or undefined. */
function cycleEdge(doc: PipelineShape): number | undefined {
  const outgoing = new Map<string, number[]>();
  doc.edges.forEach(({ from }, i) => {
    outgoing.set(from.node, [...(outgoing.get(from.node) ?? []), i]);
  });
  const state = new Map<string, "open" | "done">();
  const visit = (id: string): number | undefined => {
    state.set(id, "open");
    for (const i of outgoing.get(id) ?? []) {
      const next = doc.edges[i]?.to.node ?? "";
      if (state.get(next) === "open") return i;
      if (!state.has(next)) {
        const found = visit(next);
        if (found !== undefined) return found;
      }
    }
    state.set(id, "done");
    return undefined;
  };
  for (const id of outgoing.keys()) {
    if (state.has(id)) continue;
    const found = visit(id);
    if (found !== undefined) return found;
  }
  return undefined;
}

function checkGraph(doc: PipelineShape, ctx: z.RefinementCtx) {
  if (overCap(doc)) return;
  const ids = new Set<string>();
  doc.nodes.forEach(({ id }, i) => {
    if (ids.has(id)) {
      ctx.addIssue({
        code: "custom",
        path: ["nodes", i, "id"],
        message: `duplicate node id ${id}`,
      });
    }
    ids.add(id);
  });
  const seen = new Set<string>();
  let dangling = false;
  doc.edges.forEach(({ from, to }, i) => {
    for (const [end, ref] of [
      ["from", from],
      ["to", to],
    ] as const) {
      if (!ids.has(ref.node)) {
        dangling = true;
        ctx.addIssue({
          code: "custom",
          path: ["edges", i, end, "node"],
          message: `no node ${ref.node}`,
        });
      }
    }
    const key = JSON.stringify([from.node, from.port, to.node, to.port]);
    if (seen.has(key))
      ctx.addIssue({ code: "custom", path: ["edges", i], message: "duplicate edge" });
    seen.add(key);
  });
  if (dangling) return;
  const closing = cycleEdge(doc);
  if (closing !== undefined) {
    ctx.addIssue({ code: "custom", path: ["edges", closing], message: "edge closes a cycle" });
  }
}

/** A pipeline's nodes and edges, refusing duplicate ids, dangling or duplicate edges and cycles; node types unchecked. */
export const PipelineDocSchema = PipelineShapeSchema.superRefine(checkGraph);
export type PipelineDoc = z.infer<typeof PipelineDocSchema>;

/** PipelineDocSchema plus each node's type, config and ports checked against these node types, and, when the doc has trigger nodes, every other node reached by an edge; saves use it. */
export function pipelineDocSchemaFor(nodeTypes: ReadonlyMap<string, NodeTypeDefinition>) {
  return PipelineDocSchema.superRefine((doc, ctx) => {
    if (overCap(doc)) return;
    const outPorts = new Map<string, string[]>();
    const inPorts = new Map<string, string[]>();
    doc.nodes.forEach((node, i) => {
      const def = nodeTypes.get(node.type);
      if (!def) {
        ctx.addIssue({
          code: "custom",
          path: ["nodes", i, "type"],
          message: `unknown node type ${node.type}`,
        });
        return;
      }
      inPorts.set(node.id, def.inPorts);
      const config = def.configSchema.safeParse(node.config);
      if (config.success) {
        outPorts.set(node.id, def.outPorts(config.data));
        return;
      }
      for (const issue of config.error.issues) {
        ctx.addIssue({
          code: "custom",
          path: ["nodes", i, "config", ...issue.path],
          message: issue.message,
        });
      }
    });
    const isTrigger = (type: string) => nodeTypes.get(type)?.execution === "trigger";
    if (doc.nodes.some((n) => isTrigger(n.type))) {
      const reached = new Set(doc.edges.map((e) => e.to.node));
      doc.nodes.forEach(({ id, type }, i) => {
        if (reached.has(id) || isTrigger(type) || !nodeTypes.has(type)) return;
        const message = `${id} has no in edge; with trigger nodes, every node runs after one`;
        ctx.addIssue({ code: "custom", path: ["nodes", i], message });
      });
    }
    doc.edges.forEach(({ from, to }, i) => {
      if (outPorts.get(from.node)?.includes(from.port) === false) {
        const message = `${from.node} has no out port ${from.port}`;
        ctx.addIssue({ code: "custom", path: ["edges", i, "from", "port"], message });
      }
      if (inPorts.get(to.node)?.includes(to.port) === false) {
        const message = `${to.node} has no in port ${to.port}`;
        ctx.addIssue({ code: "custom", path: ["edges", i, "to", "port"], message });
      }
    });
  });
}
