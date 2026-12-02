import {
  type Announcements,
  type CollisionDetection,
  closestCenter,
  DndContext,
  type DragEndEvent,
  DragOverlay,
  type KeyboardCoordinateGetter,
  KeyboardSensor,
  PointerSensor,
  pointerWithin,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { GripVertical } from "lucide-react";
import { LayoutGroup, MotionConfig, useReducedMotion } from "motion/react";
import type { PointerEvent as ReactPointerEvent } from "react";
import {
  createContext,
  type ReactNode,
  type RefObject,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { STATUS_EDGE, STATUS_FILL, STATUS_INK, StatusChip } from "../ui/status-chip";
import {
  acceptsDrop,
  DROP_LABELS,
  type DropId,
  dropMove,
  dropStatus,
  handleDragEnd,
  isDropId,
  isTalksId,
} from "./drop-targets";
import { type MovableLead, useStatusChange } from "./status-change";

interface BoardDrag {
  lead: MovableLead | null;
  overId: string | null;
}

const BoardDragContext = createContext<BoardDrag>({ lead: null, overId: null });

/** The lead being dragged and the target it is over. */
export const useBoardDrag = () => useContext(BoardDragContext);

const CLOSING: DropId[] = ["close:won", "close:lost", "close:cold", "close:disqualified"];

const INSTRUCTIONS =
  "Press space to pick up. Arrow keys move between states. Space drops, Escape cancels.";

const leadOf = (item: { data: { current?: unknown } }) =>
  (item.data.current as { lead?: MovableLead } | undefined)?.lead;

const labelOf = (id: unknown) =>
  isDropId(id) ? DROP_LABELS[id] : id === "talks" ? "In talks" : "";

const announcements: Announcements = {
  onDragStart: ({ active }) => `Picked up ${leadOf(active)?.name}.`,
  onDragOver: ({ active, over }) =>
    over
      ? `${leadOf(active)?.name} is over ${labelOf(over.id)}.`
      : `${leadOf(active)?.name} is over no state.`,
  onDragEnd: ({ active, over }) =>
    dropMove({ active, over }) ? undefined : `${leadOf(active)?.name} was not moved.`,
  onDragCancel: ({ active }) => `Moving ${leadOf(active)?.name} cancelled. It was not moved.`,
};

const HALVES = ["talks:talking", "talks:replied"] as const;

/** The In talks half whose centre is nearest to `y`, once the halves are measured. */
function nearestHalf(args: Parameters<CollisionDetection>[0], y: number) {
  const distance = (id: string) => {
    const rect = args.droppableRects.get(id);
    return rect ? Math.abs(rect.top + rect.height / 2 - y) : Number.POSITIVE_INFINITY;
  };
  const [best] = [...HALVES].sort((a, b) => distance(a) - distance(b));
  return best && Number.isFinite(distance(best)) ? [{ id: best }] : null;
}

function pointerHits(args: Parameters<CollisionDetection>[0]) {
  const hits = pointerWithin(args);
  const closing = hits.filter((hit) => String(hit.id).startsWith("close:"));
  if (closing.length > 0) return closing;
  const specific = hits.filter((hit) => hit.id !== "talks");
  return specific.length > 0 ? specific : hits;
}

/** Closing states win over columns, and In talks itself resolves to its nearer half. */
const collide: CollisionDetection = (args) => {
  const hits = args.pointerCoordinates ? pointerHits(args) : closestCenter(args);
  if (hits[0]?.id !== "talks") return hits;
  const { collisionRect, pointerCoordinates } = args;
  const y = pointerCoordinates?.y ?? collisionRect.top + collisionRect.height / 2;
  return nearestHalf(args, y) ?? hits;
};

const ARROWS: Record<string, [number, number]> = {
  ArrowRight: [1, 0],
  ArrowLeft: [-1, 0],
  ArrowDown: [0, 1],
  ArrowUp: [0, -1],
};

/** Arrow keys jump the dragged card to the nearest target in that direction. */
export const jumpToTarget: KeyboardCoordinateGetter = (
  event,
  { context: { collisionRect, droppableRects, droppableContainers } },
) => {
  const dir = ARROWS[event.code];
  if (!dir || !collisionRect) return undefined;
  event.preventDefault();
  const fromX = collisionRect.left + collisionRect.width / 2;
  const fromY = collisionRect.top + collisionRect.height / 2;
  let best: { score: number; x: number; y: number } | null = null;
  for (const container of droppableContainers.getEnabled()) {
    const rect = droppableRects.get(container.id);
    if (!rect) continue;
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const along = (x - fromX) * dir[0] + (y - fromY) * dir[1];
    if (along <= 1) continue;
    const across = Math.abs((x - fromX) * dir[1]) + Math.abs((y - fromY) * dir[0]);
    const score = along + across * 2;
    if (!best || score < best.score) best = { score, x, y };
  }
  if (!best) return undefined;
  return { x: best.x - collisionRect.width / 2, y: best.y - collisionRect.height / 2 };
};

/** A drop target: ready, contacted, a half of In talks, or a closing state. */
export function useDropTarget(id: string) {
  const { lead, overId } = useBoardDrag();
  const { setNodeRef } = useDroppable({ id });
  const accepts = lead !== null && (!isDropId(id) || acceptsDrop(lead.status, id));
  const isOver = lead !== null && accepts && overId === id;
  return { setNodeRef, isOver, accepts };
}

function Target({ id, className = "" }: { id: DropId; className?: string }) {
  const { setNodeRef, isOver, accepts } = useDropTarget(id);
  const status = dropStatus(id);
  const edge = STATUS_EDGE[status];
  const pastel = edge === STATUS_FILL[status];
  const over = pastel ? edge : `color-mix(in oklab, ${edge} 45%, var(--sunken))`;
  return (
    <div
      ref={setNodeRef}
      data-drop-id={id}
      style={{
        backgroundColor: isOver ? over : `color-mix(in oklab, ${edge} 22%, var(--sunken))`,
        boxShadow: `inset 0 0 0 1px ${edge}`,
      }}
      className={`flex min-h-12 flex-1 items-center justify-center rounded-md px-4 text-label ${accepts ? "" : "opacity-40"} ${isOver && pastel ? STATUS_INK[status] : "text-ink"} ${className}`}
    >
      {DROP_LABELS[id]}
    </div>
  );
}

/** The top and height, within its column, of the part of the column above the fold and the closing states. */
function useVisiblePart(ref: RefObject<HTMLElement | null>) {
  const [part, setPart] = useState<{ top: number; height: number } | null>(null);
  useLayoutEffect(() => {
    const column = ref.current?.parentElement;
    if (!column) return;
    const measure = () => {
      const rect = column.getBoundingClientRect();
      const strip = document.querySelector("[data-closing-strip]")?.getBoundingClientRect().top;
      const top = Math.max(rect.top, 0);
      const bottom = Math.min(rect.bottom, window.innerHeight, strip ?? window.innerHeight);
      setPart({ top: top - rect.top, height: Math.max(bottom - top, 0) });
    };
    measure();
    window.addEventListener("scroll", measure, { capture: true, passive: true });
    window.addEventListener("resize", measure);
    return () => {
      window.removeEventListener("scroll", measure, { capture: true });
      window.removeEventListener("resize", measure);
    };
  }, [ref]);
  return part;
}

/** The two halves of In talks over the visible part of the column while a card is over it. */
export function TalkHalves() {
  const { overId } = useBoardDrag();
  if (!isTalksId(overId)) return null;
  return <Halves />;
}

function Halves() {
  const ref = useRef<HTMLFieldSetElement>(null);
  const part = useVisiblePart(ref);
  return (
    <fieldset
      ref={ref}
      aria-label="In talks: choose talking or replied"
      style={part ? { top: part.top, height: part.height } : undefined}
      className="absolute inset-x-0 top-0 z-10 m-0 flex h-full min-w-0 flex-col gap-2 rounded-lg border-0 bg-overlay p-2"
    >
      <Target id="talks:talking" className="flex-1" />
      <Target id="talks:replied" className="flex-1" />
    </fieldset>
  );
}

function ClosingStrip() {
  return (
    <fieldset
      aria-label="Closing states"
      data-closing-strip
      className="fixed inset-x-4 bottom-4 z-20 flex flex-col gap-2 rounded-lg bg-overlay p-3 shadow-float m-0 border-0"
    >
      <div className="flex flex-wrap gap-2">
        {CLOSING.map((id) => (
          <Target key={id} id={id} />
        ))}
      </div>
      <p className="m-0 text-center text-caption text-ink-muted">
        To mark do not contact, use the card's menu.
      </p>
    </fieldset>
  );
}

const INTERACTIVE = "a, button, input, textarea, select, [role='menuitem']";

/** Whether a pointer press picks a card up: the handle always; with a mouse or pen also the card's text and empty space, never a link or button on it. */
export function startsCardDrag(event: PointerEvent): boolean {
  if (!event.isPrimary || event.button !== 0) return false;
  const target = event.target instanceof Element ? event.target : null;
  if (!target) return false;
  if (target.closest("[data-drag-handle]")) return true;
  if (event.pointerType === "touch") return false;
  return target.closest(INTERACTIVE) === null;
}

/** The pointer sensor for cards, started by `startsCardDrag`. */
class CardPointerSensor extends PointerSensor {
  static activators = [
    {
      eventName: "onPointerDown" as const,
      handler: ({ nativeEvent }: { nativeEvent: PointerEvent }) => startsCardDrag(nativeEvent),
    },
  ];
}

/** The pointer listeners that let a card be picked up by its body, spread on the card. */
export function cardDragListeners(drag: ReturnType<typeof useLeadDrag>): {
  onPointerDown?: (event: ReactPointerEvent) => void;
} {
  const onPointerDown = drag.listeners?.onPointerDown;
  return onPointerDown ? { onPointerDown: (event) => onPointerDown(event) } : {};
}

export function useLeadDrag(lead: MovableLead) {
  return useDraggable({ id: lead.companyId, data: { lead } });
}

/** The button that picks a lead's card up with the pointer or the keyboard. */
export function DragHandle({
  lead,
  drag,
}: {
  lead: MovableLead;
  drag: ReturnType<typeof useLeadDrag>;
}) {
  return (
    <button
      type="button"
      ref={drag.setActivatorNodeRef}
      data-drag-handle={lead.companyId}
      aria-label={`Move ${lead.name}`}
      title="Drag to move"
      {...drag.attributes}
      {...drag.listeners}
      className="inline-grid size-7 shrink-0 cursor-grab touch-none select-none place-items-center rounded-pill border-0 bg-transparent p-0 text-ink-muted hover:bg-sunken hover:text-ink [-webkit-user-select:none] aria-pressed:cursor-grabbing"
    >
      <GripVertical aria-hidden size={18} strokeWidth={1.75} />
    </button>
  );
}

function Lifted({ lead }: { lead: MovableLead }) {
  return (
    <div
      data-drag-overlay
      className="flex -rotate-[1.5deg] cursor-grabbing flex-col gap-2 rounded-[calc(var(--radius-lg)-var(--space-3))] bg-raised p-4 shadow-float"
    >
      <div className="flex items-baseline gap-3">
        <span className="text-heading font-semibold">{lead.name}</span>
        <StatusChip status={lead.status} />
      </div>
    </div>
  );
}

const focusHandle = (companyId: string) =>
  document.querySelector<HTMLElement>(`[data-drag-handle="${companyId}"]`)?.focus();

/** Drag and drop for the board: cards move between columns and onto the closing states. */
export function BoardDnd({
  children,
  onDraggingChange,
}: {
  children: ReactNode;
  onDraggingChange?: (dragging: boolean) => void;
}) {
  const { requestMove } = useStatusChange();
  const reduced = useReducedMotion();
  const [drag, setDrag] = useState<BoardDrag>({ lead: null, overId: null });
  const sensors = useSensors(
    useSensor(CardPointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: jumpToTarget }),
  );
  const dragging = drag.lead !== null;
  useEffect(() => onDraggingChange?.(dragging), [dragging, onDraggingChange]);

  const end = (event: DragEndEvent) => {
    const lead = leadOf(event.active);
    setDrag({ lead: null, overId: null });
    handleDragEnd(event, requestMove);
    if (lead && !dropMove(event) && event.activatorEvent instanceof KeyboardEvent) {
      focusHandle(lead.companyId);
    }
  };

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collide}
      accessibility={{
        announcements,
        restoreFocus: false,
        screenReaderInstructions: { draggable: INSTRUCTIONS },
      }}
      onDragStart={({ active }) => setDrag({ lead: leadOf(active) ?? null, overId: null })}
      onDragOver={({ over }) =>
        setDrag((now) => ({ ...now, overId: over ? String(over.id) : null }))
      }
      onDragEnd={end}
      onDragCancel={({ active }) => {
        const lead = leadOf(active);
        setDrag({ lead: null, overId: null });
        if (lead) focusHandle(lead.companyId);
      }}
    >
      <BoardDragContext value={drag}>
        <MotionConfig reducedMotion="user" transition={{ duration: 0.18 }}>
          <LayoutGroup>{children}</LayoutGroup>
        </MotionConfig>
        {dragging && <ClosingStrip />}
        <DragOverlay dropAnimation={reduced ? null : { duration: 180, easing: "ease-out" }}>
          {drag.lead && <Lifted lead={drag.lead} />}
        </DragOverlay>
      </BoardDragContext>
    </DndContext>
  );
}
