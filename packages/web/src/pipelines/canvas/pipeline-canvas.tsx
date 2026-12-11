import type { PipelineCounts, PipelineDoc } from "@willy/shared/engine";
import {
  Background,
  BackgroundVariant,
  Controls,
  type Edge,
  type Node,
  ReactFlow,
} from "@xyflow/react";
import "./canvas.css";
import { layoutDoc, MIN_ZOOM } from "./layout";
import { NodeCard, type NodeCardData } from "./node-card";
import { portsOf } from "./ports";

const nodeTypes = { card: NodeCard };

/** One version of a pipeline drawn read-only, each node with its run counts in that version. */
export function PipelineCanvas({
  pipelineId,
  doc,
  counts,
}: {
  pipelineId: string;
  doc: PipelineDoc;
  counts: PipelineCounts;
}) {
  const places = layoutDoc(doc);
  const byNode = new Map(counts.nodes.map((n) => [n.nodeId, n]));
  const nodes: Node<NodeCardData>[] = doc.nodes.map((node) => {
    const ports = portsOf(doc, node);
    return {
      id: node.id,
      type: "card",
      position: places.get(node.id) ?? { x: 0, y: 0 },
      ariaLabel: `${ports.label} ${node.id}`,
      data: {
        nodeId: node.id,
        ...ports,
        runs: { counts: byNode.get(node.id), pipelineId, version: counts.version },
      },
    };
  });
  const edges: Edge[] = doc.edges.map((e) => ({
    id: `${e.from.node}.${e.from.port}>${e.to.node}.${e.to.port}`,
    source: e.from.node,
    sourceHandle: e.from.port,
    target: e.to.node,
    targetHandle: e.to.port,
  }));
  return (
    <section
      aria-label={`Canvas of version ${counts.version}`}
      className="pipeline-canvas h-[520px]"
    >
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        forceColorMode="dark"
        fitView
        minZoom={MIN_ZOOM}
        nodesDraggable={false}
        nodesConnectable={false}
        deleteKeyCode={null}
        proOptions={{ hideAttribution: true }}
      >
        <Background variant={BackgroundVariant.Dots} gap={24} size={1.5} />
        <Controls showInteractive={false} position="bottom-right" />
      </ReactFlow>
    </section>
  );
}
