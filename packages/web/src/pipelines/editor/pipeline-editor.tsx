import { Link, useBlocker, useNavigate } from "@tanstack/react-router";
import type { PipelineDetail, PipelineDoc } from "@willy/shared/engine";
import { ReactFlowProvider, useNodesInitialized, useReactFlow } from "@xyflow/react";
import { useEffect, useRef, useState } from "react";
import { Button } from "../../ui/button";
import { ConfirmDialog } from "../../ui/confirm-dialog";
import { freeSpot, openingViewport, placeAll, SPREAD } from "../canvas/layout";
import { ConfigPanel } from "./config-panel";
import { EditorCanvas } from "./editor-canvas";
import { fitFor, NotFitted } from "./not-fitted";
import { PalettePanel } from "./palette-panel";
import { ProblemsList } from "./problems-list";
import { SaveBar } from "./save-bar";
import { type Edge, useDraft } from "./use-draft";
import { useOffers } from "./use-offers";
import { useSave } from "./use-save";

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
  const [basedOn] = useState(pipeline?.version);
  const edit = useDraft(initial);
  const [selected, setSelected] = useState<string | null>(null);
  const offers = useOffers();
  const flow = useReactFlow();
  const canvas = useRef<HTMLElement>(null);
  const problemsList = useRef<HTMLElement>(null);
  const navigate = useNavigate();
  const finished = useRef(false);
  const leaving = useRef(false);
  const blocker = useBlocker({
    shouldBlockFn: () => !finished.current,
    disabled: !edit.unsaved,
    enableBeforeUnload: () => edit.unsaved && !finished.current,
    withResolver: true,
  });
  const saver = useSave({
    pipelineId: pipeline?.id,
    basedOn,
    draft: edit.draft,
    onSaved: (saved) => {
      finished.current = true;
      edit.markSaved();
      void navigate({
        to: "/pipelines/$id",
        params: { id: saved.id },
        search: { version: saved.version },
      });
    },
  });
  const showProblems = () => {
    problemsList.current?.focus();
    problemsList.current?.scrollIntoView?.({ block: "nearest" });
  };
  const [said, setSaid] = useState("");
  const refused = saver.refused;
  useEffect(() => {
    if (refused.length === 0) return;
    problemsList.current?.focus();
    problemsList.current?.scrollIntoView?.({ block: "nearest" });
  }, [refused]);
  const trySave = () => {
    if (edit.problems.count > 0) return showProblems();
    void saver.save();
  };

  const opened = useRef(false);
  /** Applies the opening viewport once there are measured cards, a sized canvas and a viewport that takes it. */
  const open = async () => {
    const nodes = flow.getNodes();
    const box = canvas.current?.getBoundingClientRect();
    if (opened.current || !box || box.width === 0 || nodes.length === 0) return;
    if (!nodes.every((n) => flow.getInternalNode(n.id)?.measured.width)) return;
    opened.current = await flow.setViewport(openingViewport(flow.getNodesBounds(nodes), box));
  };
  const initialized = useNodesInitialized();
  // biome-ignore lint/correctness/useExhaustiveDependencies: tries again as the cards are measured
  useEffect(() => {
    if (initialized) void open();
  }, [initialized]);
  const selectedNow = useRef(selected);
  selectedNow.current = selected;
  const keepSelectedInView = () => {
    const node = selectedNow.current ? flow.getNode(selectedNow.current) : undefined;
    const box = canvas.current?.getBoundingClientRect();
    if (!node || !box) return;
    const measured = flow.getInternalNode(node.id)?.measured;
    const width = measured?.width ?? CARD.width;
    const height = measured?.height ?? CARD.height;
    const from = flow.flowToScreenPosition(node.position);
    const to = flow.flowToScreenPosition({
      x: node.position.x + width,
      y: node.position.y + height,
    });
    const inView =
      from.x >= box.left && from.y >= box.top && to.x <= box.right && to.y <= box.bottom;
    if (inView) return;
    void flow.setCenter(node.position.x + width / 2, node.position.y + height / 2, {
      zoom: flow.getZoom(),
    });
  };
  // The canvas changes width when the settings panel opens or closes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: observes the canvas once
  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (opened.current) keepSelectedInView();
        else void open();
      });
    });
    observer.observe(element);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, []);
  const count = edit.draft.doc.nodes.length;
  // biome-ignore lint/correctness/useExhaustiveDependencies: an added node, selected, is brought into view
  useEffect(() => {
    if (count === 0) return;
    const frame = requestAnimationFrame(() => {
      if (opened.current) keepSelectedInView();
      else void open();
    });
    return () => cancelAnimationFrame(frame);
  }, [count]);

  const centre = () => {
    const box = canvas.current?.getBoundingClientRect();
    const middle = flow.screenToFlowPosition({
      x: (box?.left ?? 0) + (box?.width ?? 0) / 2,
      y: (box?.top ?? 0) + (box?.height ?? 0) / 2,
    });
    return freeSpot(edit.draft.doc, {
      x: Math.round((middle.x - CARD.width / 2) / SPREAD),
      y: Math.round((middle.y - CARD.height / 2) / SPREAD),
    });
  };
  /** Pans to a card at `position` (doc units) unless it is wholly inside the canvas. */
  const reveal = (position: { x: number; y: number }) => {
    const box = canvas.current?.getBoundingClientRect();
    const { x, y, zoom } = flow.getViewport();
    const left = position.x * SPREAD * zoom + x;
    const top = position.y * SPREAD * zoom + y;
    const inside =
      left >= 0 &&
      top >= 0 &&
      left + CARD.width * zoom <= (box?.width ?? 0) &&
      top + CARD.height * zoom <= (box?.height ?? 0);
    if (inside) return;
    void flow.setCenter(
      position.x * SPREAD + CARD.width / 2,
      position.y * SPREAD + CARD.height / 2,
      {
        zoom,
      },
    );
  };
  const place = (
    type: string,
    position: { x: number; y: number },
    config?: unknown,
    edgesOf?: (id: string) => Edge[],
    name?: string,
  ) => {
    const id = edit.addNode(type, position, config, edgesOf, name);
    setSelected(id);
    setSaid(`Added ${id}.`);
    reveal(position);
  };
  const add = (type: string, config?: unknown) => place(type, centre(), config);

  const addFit = (slug: string) => {
    const fit = fitFor(edit.draft.doc, slug);
    if (fit)
      place("fit", freeSpot(edit.draft.doc, fit.position), fit.config, fit.edgesOf, `fit-${slug}`);
  };

  return (
    <div className="flex flex-col gap-5">
      <SaveBar
        name={edit.draft.name}
        onName={edit.setName}
        editing={basedOn}
        makes={(saver.onTopOf ?? 0) + 1}
        unsaved={edit.unsaved}
        problems={edit.problems.count + saver.refused.length}
        saving={saver.saving}
        pipelineId={pipeline?.id}
        onProblems={showProblems}
        onSave={trySave}
      />
      {saver.newer !== null && pipeline && (
        <div
          role="alert"
          className="nokey flex flex-wrap items-center gap-3 rounded-md bg-raised p-4 shadow-raised"
        >
          <span>{`Version ${saver.newer} was saved since you started.`}</span>
          <Link
            to="/pipelines/$id"
            params={{ id: pipeline.id }}
            search={{ version: saver.newer }}
            target="_blank"
            className="text-ink underline underline-offset-2"
          >
            {`Open version ${saver.newer}`}
          </Link>
          <Button size="sm" onClick={() => void saver.save()}>
            Save anyway
          </Button>
        </div>
      )}
      {saver.failure && (
        <p role="alert" className="m-0 text-danger-text">
          {saver.failure}
        </p>
      )}
      <div className="flex flex-wrap items-start gap-5">
        <PalettePanel offers={offers.isError ? null : offers.data} onAdd={add} />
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
          <ProblemsList
            ref={problemsList}
            problems={edit.problems}
            refused={saver.refused}
            onPick={setSelected}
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
            unparsedText={(field) => edit.unparsedText(selected, field)}
            onUnparsed={(field, text) => edit.markUnparsed(selected, field, text)}
            onConnect={edit.connect}
            onDisconnect={edit.disconnect}
            onRemove={() => {
              edit.removeNode(selected);
              setSelected(null);
              setSaid(`Removed ${selected}.`);
              canvas.current?.focus();
            }}
          />
        )}
      </div>
      <p role="status" aria-label="Editor changes" className="sr-only">
        {said}
      </p>
      <ConfirmDialog
        title="Leave without saving?"
        description="Your unsaved changes will be lost."
        confirmLabel="Leave"
        cancelLabel="Stay"
        open={blocker.status === "blocked"}
        onOpenChange={(open) => {
          if (!open && !leaving.current) blocker.reset?.();
          leaving.current = false;
        }}
        onConfirm={() => {
          leaving.current = true;
          blocker.proceed?.();
        }}
      />
    </div>
  );
}
