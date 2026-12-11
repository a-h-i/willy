import { type PipelineDoc, PipelineNameSchema, pipelineDocSchemaFor } from "@willy/shared/engine";
import { type ConfigField, configJsonSchema, NODE_TYPES } from "@willy/shared/nodes";

type FreeText = ConfigField & { minLength?: number; pattern?: string };

import { useMemo, useReducer, useState } from "react";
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

const MISSING = /^Invalid input: expected .+, received undefined$/;
const NOT_JSON = "This is not valid JSON.";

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
  const message = (text: string) => (MISSING.test(text) ? "Required" : text);
  const problems: Problems = { nodes: new Map(), edges: new Map(), other: [], count: 0 };
  const push = <K>(map: Map<string, K[]>, key: string, value: K) =>
    map.set(key, [...(map.get(key) ?? []), value]);
  const named = PipelineNameSchema.safeParse(draft.name);
  if (!named.success) problems.other.push(...named.error.issues.map((i) => i.message));
  const parsed = schema().safeParse(draft.doc);
  for (const issue of parsed.error?.issues ?? []) {
    const [kind, index, ...rest] = issue.path;
    const node = kind === "nodes" && typeof index === "number" ? draft.doc.nodes[index] : undefined;
    const edge = kind === "edges" && typeof index === "number" ? draft.doc.edges[index] : undefined;
    if (node) {
      const field = rest[0] === "config" ? rest.slice(1).join(".") : "";
      push(problems.nodes, node.id, { field, message: message(issue.message) });
    } else if (edge) {
      push(problems.edges, edgeKey(edge), message(issue.message));
    } else {
      problems.other.push(message(issue.message));
    }
  }
  return counted(problems);
}

function counted(problems: Problems): Problems {
  const nodeCount = [...problems.nodes.values()].reduce((sum, list) => sum + list.length, 0);
  const edgeCount = [...problems.edges.values()].reduce((sum, list) => sum + list.length, 0);
  return { ...problems, count: nodeCount + edgeCount + problems.other.length };
}

/** `problems` plus a problem on each node field whose JSON text the person has not made parse; keys are `<node id>\0<field>`. */
function withUnparsed(
  problems: Problems,
  unparsed: ReadonlyMap<string, string>,
  doc: PipelineDoc,
): Problems {
  const ids = new Set(doc.nodes.map((n) => n.id));
  const nodes = new Map(problems.nodes);
  for (const key of unparsed.keys()) {
    const [id = "", field = ""] = key.split("\0");
    if (ids.has(id)) nodes.set(id, [...(nodes.get(id) ?? []), { field, message: NOT_JSON }]);
  }
  return counted({ ...problems, nodes });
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

/** `base` when no node of `doc` has it, else `base-<n>` with the smallest n from 2 no node has. */
export function freeName(doc: PipelineDoc, base: string): string {
  const taken = new Set(doc.nodes.map((n) => n.id));
  let n = 2;
  let id = base;
  while (taken.has(id)) id = `${base}-${n++}`;
  return id;
}

/** The values a new node of `type` starts with: false for each required boolean, "" for each required string any text fits. */
function seeds(type: string): Record<string, string | boolean> {
  const def = NODE_TYPES.get(type);
  if (!def) return {};
  const schema = configJsonSchema(def) as ConfigField & { properties?: Record<string, FreeText> };
  return Object.fromEntries(
    (schema.required ?? []).flatMap((key): [string, string | boolean][] => {
      const field = schema.properties?.[key];
      if (field?.type === "boolean") return [[key, false]];
      const free = field?.type === "string" && !field.minLength && !field.pattern && !field.enum;
      return free ? [[key, ""]] : [];
    }),
  );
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
  const checked = useMemo(() => validate(draft), [withoutPositions]);
  const [unparsed, setUnparsed] = useState<ReadonlyMap<string, string>>(new Map());
  const problems = useMemo(
    () => withUnparsed(checked, unparsed, draft.doc),
    [checked, unparsed, draft.doc],
  );
  return {
    draft,
    problems,
    unsaved,
    markSaved,
    /** The JSON text of a node field that does not parse, kept until it parses or the node goes. */
    unparsedText: (nodeId: string, field: string) => unparsed.get(`${nodeId}\0${field}`),
    /** Records a node field's JSON text that does not parse, or null once it does; an unparsed field is a problem. */
    markUnparsed: (nodeId: string, field: string, text: string | null) =>
      setUnparsed((current) => {
        const key = `${nodeId}\0${field}`;
        if (current.get(key) === (text ?? undefined)) return current;
        const next = new Map(current);
        if (text === null) next.delete(key);
        else next.set(key, text);
        return next;
      }),
    setName: (name: string) => dispatch({ kind: "name", name }),
    /** Adds a node of `type` at `position`, with `config` and the edges `edgesOf` names for its id, called `name` when given; returns the id. */
    /** Adds a node of `type`, its required switches off and its required free text empty unless `config` sets them. */
    addNode: (
      type: string,
      position: Position,
      config: unknown = {},
      edgesOf: (id: string) => Edge[] = () => [],
      name?: string,
    ) => {
      const id = name ? freeName(draft.doc, name) : freeId(draft.doc, type);
      dispatch({
        kind: "add",
        node: {
          id,
          type,
          config: { ...seeds(type), ...(config as object) } as Node["config"],
          position,
        },
        edges: edgesOf(id),
      });
      return id;
    },
    moveNode: (id: string, position: Position) => dispatch({ kind: "move", id, position }),
    removeNode: (id: string) => {
      setUnparsed((current) => {
        const kept = [...current].filter(([key]) => !key.startsWith(`${id}\0`));
        return kept.length === current.size ? current : new Map(kept);
      });
      dispatch({ kind: "remove", id });
    },
    connect: (edge: Edge) => dispatch({ kind: "connect", edge }),
    disconnect: (edge: Edge) => dispatch({ kind: "disconnect", edge }),
    setConfig: (id: string, config: unknown) => dispatch({ kind: "config", id, config }),
  };
}
