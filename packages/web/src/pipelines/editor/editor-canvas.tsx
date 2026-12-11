import type { PipelineDoc } from "@willy/shared/engine";
import { edgeIssue } from "@willy/shared/nodes";
import {
  Background,
  BackgroundVariant,
  type Connection,
  Controls,
  type Edge,
  type Node,
  type OnEdgesChange,
  type OnNodesChange,
  ReactFlow,
} from "@xyflow/react";
import { useState } from "react";
import "../canvas/canvas.css";
import { FIT_MIN_ZOOM, layoutDoc, MIN_ZOOM, SPREAD } from "../canvas/layout";
import { NodeCard, type NodeCardData } from "../canvas/node-card";
import { portsOf } from "../canvas/ports";
import { type Edge as DocEdge, edgeKey, type Problems } from "./use-draft";

const nodeTypes = { card: NodeCard };
const DELETE_KEYS = ["Delete", "Backspace"];

function detailOf(node: PipelineDoc["nodes"][number]): string | undefined {
  const config = node.config as Record<string, unknown> | null;
  const named = config?.service ?? config?.tool;
  return typeof named === "string" ? named : undefined;
}

const toDocEdge = (c: {
  source: string;
  sourceHandle?: string | null;
  target: string;
  targetHandle?: string | null;
}): DocEdge => ({
  from: { node: c.source, port: c.sourceHandle ?? "" },
  to: { node: c.target, port: c.targetHandle ?? "" },
});

/** The draft drawn with React Flow's interaction: drag to move, handle to handle to connect, Delete to remove the selection. */
export function EditorCanvas({
  doc,
  selected,
  problems,
  onSelect,
  onMove,
  onConnect,
  onDeleteNodes,
  onDeleteEdges,
  ref,
}: {
  doc: PipelineDoc;
  selected: string | null;
  problems: Problems;
  onSelect: (id: string | null) => void;
  onMove: (id: string, position: { x: number; y: number }) => void;
  onConnect: (edge: DocEdge) => void;
  onDeleteNodes: (ids: string[]) => void;
  onDeleteEdges: (edges: DocEdge[]) => void;
  ref?: React.Ref<HTMLElement>;
}) {
  const [refusal, setRefusal] = useState<string | null>(null);
  const [selectedEdges, setSelectedEdges] = useState<string[]>([]);
  const places = layoutDoc(doc);
  const nodes: Node<NodeCardData>[] = doc.nodes.map((node) => ({
    id: node.id,
    type: "card",
    position: places.get(node.id) ?? { x: 0, y: 0 },
    selected: node.id === selected,
    ariaLabel: `${portsOf(doc, node).label} ${node.id}`,
    data: {
      nodeId: node.id,
      ...portsOf(doc, node),
      problems: problems.nodes.get(node.id)?.length ?? 0,
      detail: detailOf(node),
    },
  }));
  const edges: Edge[] = doc.edges.map((e) => {
    const id = edgeKey(e);
    return {
      id,
      source: e.from.node,
      sourceHandle: e.from.port,
      target: e.to.node,
      targetHandle: e.to.port,
      selected: selectedEdges.includes(id),
      className: problems.edges.has(id) ? "problem" : undefined,
    };
  });

  const onNodesChange = (changes: Parameters<OnNodesChange<Node<NodeCardData>>>[0]) => {
    let next = selected;
    for (const change of changes) {
      if (change.type === "position" && change.position) {
        onMove(change.id, {
          x: Math.round(change.position.x / SPREAD),
          y: Math.round(change.position.y / SPREAD),
        });
      } else if (change.type === "select") {
        if (change.selected) next = change.id;
        else if (next === change.id) next = null;
      }
    }
    if (next !== selected) onSelect(next);
  };
  const onEdgesChange = (changes: Parameters<OnEdgesChange>[0]) => {
    let next = selectedEdges;
    for (const change of changes) {
      if (change.type !== "select") continue;
      next = change.selected
        ? [...next.filter((id) => id !== change.id), change.id]
        : next.filter((id) => id !== change.id);
    }
    if (next !== selectedEdges) setSelectedEdges(next);
  };
  const isValidConnection = (c: Connection | Edge) => {
    const issue = edgeIssue(doc, toDocEdge(c));
    setRefusal(issue);
    return issue === null;
  };

  return (
    <>
      <section
        ref={ref}
        aria-label="Pipeline canvas"
        tabIndex={-1}
        className="pipeline-canvas h-[600px] min-w-0"
      >
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          forceColorMode="dark"
          fitView
          fitViewOptions={{ minZoom: FIT_MIN_ZOOM }}
          minZoom={MIN_ZOOM}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          isValidConnection={isValidConnection}
          onConnectStart={() => setRefusal(null)}
          onConnectEnd={() => setRefusal(null)}
          onConnect={(c) => {
            setRefusal(null);
            onConnect(toDocEdge(c));
          }}
          onNodesDelete={(deleted) => onDeleteNodes(deleted.map((n) => n.id))}
          onEdgesDelete={(deleted) => onDeleteEdges(deleted.map(toDocEdge))}
          onPaneClick={() => onSelect(null)}
          deleteKeyCode={DELETE_KEYS}
          proOptions={{ hideAttribution: true }}
        >
          <Background variant={BackgroundVariant.Dots} gap={24} size={1.5} />
          <Controls showInteractive={false} position="bottom-right" />
        </ReactFlow>
      </section>
      <p role="status" className="m-0 text-caption text-ink-muted empty:hidden">
        {refusal}
      </p>
    </>
  );
}
