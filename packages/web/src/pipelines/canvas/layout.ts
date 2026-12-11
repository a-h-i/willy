import type { PipelineDoc } from "@willy/shared/engine";

/** How far stored positions are spread on the canvas: seeds sit on a 240 × 120 grid, tighter than a card with counts. */
export const SPREAD = 1.25;

/** How far a canvas may zoom out, so fitting a tall pipeline is not stopped at React Flow's 0.5. */
export const MIN_ZOOM = 0.1;

/** The least zoom the editor opens or refits at, so a card's text stays readable. */
export const READABLE_ZOOM = 0.9;

const EDGE = 24;

/** The viewport that shows a graph's `bounds` whole at up to 1x, or, when that is below `READABLE_ZOOM`, shows it at that zoom from its left and, when too tall, top edge, where the flow starts. */
export function openingViewport(
  bounds: { x: number; y: number; width: number; height: number },
  canvas: { width: number; height: number },
): { x: number; y: number; zoom: number } {
  const fit = Math.min(
    (canvas.width - 2 * EDGE) / Math.max(bounds.width, 1),
    (canvas.height - 2 * EDGE) / Math.max(bounds.height, 1),
    1,
  );
  const zoom = Math.max(fit, READABLE_ZOOM);
  const place = (start: number, length: number, room: number) =>
    length * zoom <= room - 2 * EDGE
      ? (room - length * zoom) / 2 - start * zoom
      : EDGE - start * zoom;
  return {
    x: place(bounds.x, bounds.width, canvas.width),
    y: place(bounds.y, bounds.height, canvas.height),
    zoom,
  };
}

const COLUMN = 300;
const ROW = 150;

/** Each node's place on the canvas: its stored position spread out, or, when any node has none, a layered layout. */
export function layoutDoc(doc: PipelineDoc): Map<string, { x: number; y: number }> {
  if (doc.nodes.every((n) => n.position)) {
    return new Map(
      doc.nodes.map((n) => [
        n.id,
        { x: (n.position?.x ?? 0) * SPREAD, y: (n.position?.y ?? 0) * SPREAD },
      ]),
    );
  }
  const column = new Map(doc.nodes.map((n) => [n.id, 0]));
  // The graph is acyclic and capped, so as many passes as nodes settle every longest path.
  for (let pass = 0; pass < doc.nodes.length; pass++) {
    for (const { from, to } of doc.edges) {
      const next = (column.get(from.node) ?? 0) + 1;
      if (next > (column.get(to.node) ?? 0)) column.set(to.node, next);
    }
  }
  const rows = new Map<number, number>();
  return new Map(
    doc.nodes.map((n) => {
      const col = column.get(n.id) ?? 0;
      const row = rows.get(col) ?? 0;
      rows.set(col, row + 1);
      return [n.id, { x: col * COLUMN, y: row * ROW }];
    }),
  );
}

/** The doc with every node given a position, in doc units: its own, or its place in the layered layout. */
export function placeAll(doc: PipelineDoc): PipelineDoc {
  const places = layoutDoc(doc);
  return {
    ...doc,
    nodes: doc.nodes.map((n) => {
      const place = places.get(n.id) ?? { x: 0, y: 0 };
      return n.position
        ? n
        : { ...n, position: { x: Math.round(place.x / SPREAD), y: Math.round(place.y / SPREAD) } };
    }),
  };
}

const CARD_W = 210;
const CARD_H = 100;

/** `start`, or the first place below it, in doc units, where a new card overlaps none of the doc's. */
export function freeSpot(doc: PipelineDoc, start: { x: number; y: number }) {
  const spot = { ...start };
  const taken = () =>
    doc.nodes.some(
      (n) =>
        n.position &&
        Math.abs(n.position.x - spot.x) < CARD_W &&
        Math.abs(n.position.y - spot.y) < CARD_H,
    );
  while (taken()) spot.y += CARD_H;
  return spot;
}
