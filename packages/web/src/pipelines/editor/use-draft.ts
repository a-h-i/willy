import { type PipelineDoc, pipelineDocSchemaFor } from "@willy/shared/engine";
import { NODE_TYPES } from "@willy/shared/nodes";
import { useMemo, useReducer } from "react";
import { useUnsaved } from "../../ui/unsaved";

type Node = PipelineDoc["nodes"][number];
export type Edge = PipelineDoc["edges"][number];
type Position = { x: number; y: number };

/** What the editor changes: the pipeline's name and its graph. */
export interface Draft {
  name: string;
  doc: PipelineDoc;
}

/** One issue on a node: the config field it is about (dotted path, empty for the node itself) and what is wrong. */
export interface FieldProblem {
  field: string;
  message: string;
}

/** The draft's issues by node id, by edge key and the rest, with their total. */
export interface Problems {
  nodes: Map<string, FieldProblem[]>;
  edges: Map<string, string[]>;
  other: string[];
  count: number;
}

const NAME_MAX = 100;

/** The key an edge goes by on the canvas and in the problems. */
export const edgeKey = (e: Edge) => `${e.from.node}.${e.from.port}>${e.to.node}.${e.to.port}`;

let docSchema: ReturnType<typeof pipelineDocSchemaFor> | undefined;
const schema = () => {
  docSchema ??= pipelineDocSchemaFor(NODE_TYPES);
  return docSchema;
};

/** The message of the first problem on `field` or inside it. */
export function problemOn(problems: FieldProblem[] | undefined, field: string) {
  return problems?.find((p) => p.field === field || p.field.startsWith(`${field}.`))?.message;
}

/** Every issue of the draft, sorted by what it is about. */
export function validate(draft: Draft): Problems {
  const problems: Problems = { nodes: new Map(), edges: new Map(), other: [], count: 0 };
  const push = <K>(map: Map<string, K[]>, key: string, value: K) =>
    map.set(key, [...(map.get(key) ?? []), value]);
  const name = draft.name.trim();
  if (name === "") problems.other.push("The name is required.");
  else if (name.length > NAME_MAX)
    problems.other.push(`The name is at most ${NAME_MAX} characters.`);
  const parsed = schema().safeParse(draft.doc);
  for (const issue of parsed.error?.issues ?? []) {
    const [kind, index, ...rest] = issue.path;
    const node = kind === "nodes" && typeof index === "number" ? draft.doc.nodes[index] : undefined;
    const edge = kind === "edges" && typeof index === "number" ? draft.doc.edges[index] : undefined;
    if (node) {
      const field = rest[0] === "config" ? rest.slice(1).join(".") : "";
      push(problems.nodes, node.id, { field, message: issue.message });
    } else if (edge) {
      push(problems.edges, edgeKey(edge), issue.message);
    } else {
      problems.other.push(issue.message);
    }
  }
  const nodeCount = [...problems.nodes.values()].reduce((sum, list) => sum + list.length, 0);
  const edgeCount = [...problems.edges.values()].reduce((sum, list) => sum + list.length, 0);
  problems.count = nodeCount + edgeCount + problems.other.length;
  return problems;
}

type Action =
  | { kind: "name"; name: string }
  | { kind: "add"; node: Node; edges: Edge[] }
  | { kind: "move"; id: string; position: Position }
  | { kind: "remove"; id: string }
  | { kind: "connect"; edge: Edge }
  | { kind: "disconnect"; edge: Edge }
  | { kind: "config"; id: string; config: unknown };

const sameEdge = (a: Edge, b: Edge) => edgeKey(a) === edgeKey(b);

function reduce(draft: Draft, action: Action): Draft {
  const { doc } = draft;
  switch (action.kind) {
    case "name":
      return { ...draft, name: action.name };
    case "add":
      return {
        ...draft,
        doc: { nodes: [...doc.nodes, action.node], edges: [...doc.edges, ...action.edges] },
      };
    case "move":
      return {
        ...draft,
        doc: {
          ...doc,
          nodes: doc.nodes.map((n) =>
            n.id === action.id ? { ...n, position: action.position } : n,
          ),
        },
      };
    case "remove":
      return {
        ...draft,
        doc: {
          nodes: doc.nodes.filter((n) => n.id !== action.id),
          edges: doc.edges.filter((e) => e.from.node !== action.id && e.to.node !== action.id),
        },
      };
    case "connect":
      return { ...draft, doc: { ...doc, edges: [...doc.edges, action.edge] } };
    case "disconnect":
      return {
        ...draft,
        doc: { ...doc, edges: doc.edges.filter((e) => !sameEdge(e, action.edge)) },
      };
    case "config":
      return {
        ...draft,
        doc: {
          ...doc,
          nodes: doc.nodes.map((n) =>
            n.id === action.id ? { ...n, config: action.config as Node["config"] } : n,
          ),
        },
      };
  }
}

/** The id `<type>-<n>` with the smallest n no node of `doc` has. */
export function freeId(doc: PipelineDoc, type: string): string {
  const taken = new Set(doc.nodes.map((n) => n.id));
  let n = 1;
  while (taken.has(`${type}-${n}`)) n++;
  return `${type}-${n}`;
}

/** The pipeline being edited: a reducer over its name and graph that starts from `initial` and never takes a later one, with its issues. */
export function useDraft(initial: Draft) {
  const [draft, dispatch] = useReducer(reduce, initial);
  const { unsaved, markSaved } = useUnsaved(draft);
  const withoutPositions = JSON.stringify([
    draft.name,
    draft.doc.nodes.map(({ position: _, ...node }) => node),
    draft.doc.edges,
  ]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a move changes no issue, so only the draft without positions revalidates
  const problems = useMemo(() => validate(draft), [withoutPositions]);
  return {
    draft,
    problems,
    unsaved,
    markSaved,
    setName: (name: string) => dispatch({ kind: "name", name }),
    /** Adds a node of `type` at `position`, with `config` and the edges `edgesOf` names for its id; returns the id. */
    addNode: (
      type: string,
      position: Position,
      config: unknown = {},
      edgesOf: (id: string) => Edge[] = () => [],
    ) => {
      const id = freeId(draft.doc, type);
      dispatch({
        kind: "add",
        node: { id, type, config: config as Node["config"], position },
        edges: edgesOf(id),
      });
      return id;
    },
    moveNode: (id: string, position: Position) => dispatch({ kind: "move", id, position }),
    removeNode: (id: string) => dispatch({ kind: "remove", id }),
    connect: (edge: Edge) => dispatch({ kind: "connect", edge }),
    disconnect: (edge: Edge) => dispatch({ kind: "disconnect", edge }),
    setConfig: (id: string, config: unknown) => dispatch({ kind: "config", id, config }),
  };
}
