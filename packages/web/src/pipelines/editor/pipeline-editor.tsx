import type { PipelineDetail, PipelineDoc } from "@willy/shared/engine";
import { ReactFlowProvider, useReactFlow } from "@xyflow/react";
import { useRef, useState } from "react";
import { placeAll, SPREAD } from "../canvas/layout";
import { ConfigPanel } from "./config-panel";
import { EditorCanvas } from "./editor-canvas";
import { fitFor, NotFitted } from "./not-fitted";
import { PalettePanel } from "./palette-panel";
import { useDraft } from "./use-draft";
import { useOffers } from "./use-offers";

const EMPTY: PipelineDoc = { nodes: [], edges: [] };
const CARD = { width: 256, height: 80 };

/** The pipeline editor: a draft of `pipeline` (a new one when there is none) with its palette and canvas. */
export function PipelineEditor({ pipeline }: { pipeline?: PipelineDetail }) {
  return (
    <ReactFlowProvider>
      <EditorBody pipeline={pipeline} />
    </ReactFlowProvider>
  );
}

function EditorBody({ pipeline }: { pipeline?: PipelineDetail }) {
  const [initial] = useState(() => ({
    name: pipeline?.name ?? "",
    doc: pipeline ? placeAll(pipeline.doc) : EMPTY,
  }));
  const edit = useDraft(initial);
  const [selected, setSelected] = useState<string | null>(null);
  const offers = useOffers();
  const flow = useReactFlow();
  const canvas = useRef<HTMLElement>(null);

  const centre = () => {
    const box = canvas.current?.getBoundingClientRect();
    const middle = flow.screenToFlowPosition({
      x: (box?.left ?? 0) + (box?.width ?? 0) / 2,
      y: (box?.top ?? 0) + (box?.height ?? 0) / 2,
    });
    const nudge = (edit.draft.doc.nodes.length % 5) * 24;
    return {
      x: Math.round((middle.x - CARD.width / 2 + nudge) / SPREAD),
      y: Math.round((middle.y - CARD.height / 2 + nudge) / SPREAD),
    };
  };
  const add = (type: string, config?: unknown) => setSelected(edit.addNode(type, centre(), config));

  const addFit = (slug: string) => {
    const fit = fitFor(edit.draft.doc, slug);
    if (fit) setSelected(edit.addNode("fit", fit.position, fit.config, fit.edgesOf));
  };

  return (
    <div className="flex flex-col gap-5">
      <h1 className="m-0 text-display">{edit.draft.name || "New pipeline"}</h1>
      <div className="flex flex-wrap items-start gap-5">
        <PalettePanel offers={offers.data ?? []} onAdd={add} />
        <div className="flex min-w-[320px] flex-1 flex-col gap-3">
          <NotFitted doc={edit.draft.doc} onAdd={addFit} />
          <EditorCanvas
            ref={canvas}
            doc={edit.draft.doc}
            selected={selected}
            problems={edit.problems}
            onSelect={setSelected}
            onMove={edit.moveNode}
            onConnect={edit.connect}
            onDeleteNodes={(ids) => {
              for (const id of ids) edit.removeNode(id);
              setSelected((current) => (current && ids.includes(current) ? null : current));
            }}
            onDeleteEdges={(edges) => {
              for (const edge of edges) edit.disconnect(edge);
            }}
          />
        </div>
        {selected && (
          <ConfigPanel
            key={selected}
            doc={edit.draft.doc}
            nodeId={selected}
            problems={edit.problems.nodes.get(selected) ?? []}
            offers={offers.data ?? []}
            onConfig={(config) => edit.setConfig(selected, config)}
            onConnect={edit.connect}
            onDisconnect={edit.disconnect}
            onRemove={() => {
              edit.removeNode(selected);
              setSelected(null);
            }}
          />
        )}
      </div>
    </div>
  );
}
