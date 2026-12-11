import { describe, expect, test } from "bun:test";
import { openingViewport, READABLE_ZOOM } from "../src/pipelines/canvas/layout";

const canvas = { width: 1000, height: 600 };

describe("the editor's opening viewport", () => {
  test("a graph that fits at full size is centred at 1x", () => {
    const view = openingViewport({ x: 0, y: 0, width: 400, height: 200 }, canvas);
    expect(view).toEqual({ x: 300, y: 200, zoom: 1 });
  });

  test("a graph that fits at a readable zoom is fitted whole", () => {
    const view = openingViewport({ x: 0, y: 0, width: 1000, height: 200 }, canvas);
    expect(view.zoom).toBeGreaterThanOrEqual(READABLE_ZOOM);
    expect(view.zoom).toBeLessThan(1);
    expect(view.x).toBeCloseTo((1000 - 1000 * view.zoom) / 2);
  });

  test("a graph too wide to read whole opens at the readable zoom from its start, the left edge", () => {
    const view = openingViewport({ x: -50, y: 10, width: 2400, height: 300 }, canvas);
    expect(view.zoom).toBe(READABLE_ZOOM);
    expect(view.x).toBeCloseTo(24 + 50 * READABLE_ZOOM);
    expect(view.y).toBeCloseTo((600 - 300 * READABLE_ZOOM) / 2 - 10 * READABLE_ZOOM);
  });

  test("a graph too tall to read whole opens from its top", () => {
    const view = openingViewport({ x: 0, y: 0, width: 300, height: 2000 }, canvas);
    expect(view.zoom).toBe(READABLE_ZOOM);
    expect(view.y).toBe(24);
  });
});
