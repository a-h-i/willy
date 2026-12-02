import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";

interface Thumb {
  top: number;
  height: number;
}

const MIN_THUMB = 24;

function thumbOf(el: HTMLElement): Thumb | null {
  const { scrollTop, scrollHeight, clientHeight } = el;
  if (scrollHeight <= clientHeight) return null;
  const height = Math.max(MIN_THUMB, (clientHeight * clientHeight) / scrollHeight);
  const top = (scrollTop / (scrollHeight - clientHeight)) * (clientHeight - height);
  return { top, height };
}

/** A fixed-height panel whose content scrolls inside it: no native scrollbar, a thin thumb, fading edges; `footer` stays pinned below. */
export function ScrollPanel({
  label,
  children,
  footer,
  className = "",
}: {
  label: string;
  children: ReactNode;
  footer?: ReactNode;
  className?: string;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const [thumb, setThumb] = useState<Thumb | null>(null);
  const update = useCallback(() => {
    if (scroller.current) setThumb(thumbOf(scroller.current));
  }, []);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [update]);

  return (
    <div className={`flex h-130 flex-col gap-3 rounded-lg bg-sunken p-3 ${className}`}>
      <div className="relative min-h-0 flex-1">
        {/* biome-ignore lint/a11y/useSemanticElements: a scrollable region the keyboard can focus */}
        <div
          ref={scroller}
          role="region"
          aria-label={label}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: a keyboard user must be able to scroll the region
          tabIndex={0}
          onScroll={update}
          className="scroll-fade scroll-hidden h-full py-6 pr-4"
        >
          <div className="flex flex-col gap-3">{children}</div>
        </div>
        {thumb && (
          <span
            aria-hidden
            data-testid="scroll-thumb"
            className="pointer-events-none absolute right-1.5 w-1 rounded-pill bg-line-strong"
            style={{ top: `${thumb.top}px`, height: `${thumb.height}px` }}
          />
        )}
      </div>
      {footer}
    </div>
  );
}
