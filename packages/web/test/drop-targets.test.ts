import { describe, expect, mock, test } from "bun:test";
import { acceptsDrop, type DropId, dropMove, handleDragEnd } from "../src/leads/drop-targets";
import type { MovableLead } from "../src/leads/status-change";

const biff: MovableLead = {
  companyId: "6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8c01",
  name: "Biff Ltd",
  status: "contacted",
  prospect: false,
  topService: null,
  pitched: [],
};

const dragged = (over: { id: string | number } | null, lead: MovableLead = biff) => ({
  active: { data: { current: { lead } } },
  over,
});

describe("drop targets", () => {
  test("a drop on each target asks for its state", () => {
    const lead = { ...biff, status: "new" as const };
    const expected: Record<DropId, string> = {
      ready: "ready",
      contacted: "contacted",
      "talks:talking": "talking",
      "talks:replied": "replied",
      "close:won": "won",
      "close:lost": "lost",
      "close:cold": "cold",
      "close:disqualified": "disqualified",
    };
    for (const [id, status] of Object.entries(expected)) {
      expect(dropMove(dragged({ id: id as DropId }, lead))?.to).toBe(status as never);
    }
  });

  test("a card cannot be dropped on its own state", () => {
    expect(acceptsDrop("contacted", "contacted")).toBe(false);
    expect(acceptsDrop("talking", "talks:talking")).toBe(false);
    expect(acceptsDrop("replied", "talks:talking")).toBe(true);
    expect(acceptsDrop("contacted", "talks:replied")).toBe(true);
  });

  test("a drop with a target calls requestMove with the lead and the target's state", () => {
    const requestMove = mock();
    handleDragEnd(dragged({ id: "close:won" }), requestMove);
    expect(requestMove).toHaveBeenCalledWith(biff, "won");
  });

  test("a drop outside, on a container, on its own state or on an unknown id calls nothing", () => {
    const requestMove = mock();
    handleDragEnd(dragged(null), requestMove);
    handleDragEnd(dragged({ id: "talks" }), requestMove);
    handleDragEnd(dragged({ id: "contacted" }), requestMove);
    handleDragEnd(dragged({ id: "close:do_not_contact" }), requestMove);
    handleDragEnd({ active: { data: {} }, over: { id: "ready" } }, requestMove);
    expect(requestMove).not.toHaveBeenCalled();
  });
});
