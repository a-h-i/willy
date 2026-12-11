/** React Flow's documented test shims: element sizes, a ResizeObserver that reports at once, DOMMatrixReadOnly and getBBox. */
class ImmediateResizeObserver {
  constructor(private readonly callback: ResizeObserverCallback) {}

  observe(target: Element) {
    setTimeout(() => this.callback([{ target } as ResizeObserverEntry], this), 0);
  }

  unobserve() {}

  disconnect() {}
}

class ScaleMatrix {
  m22: number;
  constructor(transform: string) {
    const scale = transform?.match(/scale\(([1-9.])\)/)?.[1];
    this.m22 = scale !== undefined ? +scale : 1;
  }
}

/** Mouse and pointer events carry the window as their view, as browsers' do; d3-drag reads `event.view`, and user-event clears it. */
function giveEventsAView() {
  let owner = Object.getPrototypeOf(globalThis.document.body);
  while (!Object.hasOwn(owner, "dispatchEvent")) owner = Object.getPrototypeOf(owner);
  const dispatch = owner.dispatchEvent;
  owner.dispatchEvent = function (this: EventTarget, event: Event) {
    if (event instanceof globalThis.MouseEvent && !event.view) {
      Object.defineProperty(event, "view", { value: globalThis.window, configurable: true });
    }
    return dispatch.call(this, event);
  };
}

let installed = false;

/** Installs the shims once for the test process. */
export function mockReactFlow() {
  if (installed) return;
  installed = true;
  giveEventsAView();
  globalThis.ResizeObserver = ImmediateResizeObserver as unknown as typeof ResizeObserver;
  globalThis.DOMMatrixReadOnly = ScaleMatrix as unknown as typeof DOMMatrixReadOnly;
  Object.defineProperties(globalThis.HTMLElement.prototype, {
    offsetHeight: {
      get(this: HTMLElement) {
        return Number.parseFloat(this.style.height) || 1;
      },
    },
    offsetWidth: {
      get(this: HTMLElement) {
        return Number.parseFloat(this.style.width) || 1;
      },
    },
  });
  (globalThis.SVGElement.prototype as unknown as { getBBox: () => DOMRect }).getBBox = () =>
    ({ x: 0, y: 0, width: 0, height: 0 }) as DOMRect;
}
