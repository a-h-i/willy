import { describe, expect, test } from "bun:test";
import { startsCardDrag } from "../src/leads/board-dnd";

function pointerDown(target: Element, init: Partial<PointerEvent> = {}) {
  return {
    target,
    button: 0,
    isPrimary: true,
    pointerType: "mouse",
    ...init,
  } as unknown as PointerEvent;
}

function card() {
  const article = document.createElement("article");
  article.innerHTML = `<button data-drag-handle="x">grip</button><h3>Waffle</h3><a href="/leads/x">Waffle</a><p>quote</p><button>Mark contacted</button>`;
  return {
    handle: article.querySelector("[data-drag-handle]") as Element,
    title: article.querySelector("h3") as Element,
    quote: article.querySelector("p") as Element,
    link: article.querySelector("a") as Element,
    action: article.querySelectorAll("button")[1] as Element,
  };
}

describe("picking a card up with the pointer", () => {
  test("the mouse picks the card up from its handle, title or empty space", () => {
    const c = card();
    expect(startsCardDrag(pointerDown(c.handle))).toBe(true);
    expect(startsCardDrag(pointerDown(c.title))).toBe(true);
    expect(startsCardDrag(pointerDown(c.quote))).toBe(true);
  });

  test("links and buttons on the card keep their click", () => {
    const c = card();
    expect(startsCardDrag(pointerDown(c.link))).toBe(false);
    expect(startsCardDrag(pointerDown(c.action))).toBe(false);
  });

  test("touch picks the card up only from its handle, so the page still scrolls", () => {
    const c = card();
    expect(startsCardDrag(pointerDown(c.handle, { pointerType: "touch" }))).toBe(true);
    expect(startsCardDrag(pointerDown(c.title, { pointerType: "touch" }))).toBe(false);
  });

  test("a secondary button never picks the card up", () => {
    const c = card();
    expect(startsCardDrag(pointerDown(c.title, { button: 2 }))).toBe(false);
  });
});
