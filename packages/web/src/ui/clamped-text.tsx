import { X } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "./button";
import { Dialog, DialogClose } from "./dialog";

/** Text cut to two lines; when it is cut, a button that opens the full text in a dialog titled `label`. */
export function ClampedText({
  label,
  text,
  className = "",
}: {
  label: string;
  text: string;
  className?: string;
}) {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const [cut, setCut] = useState(false);

  useEffect(() => {
    if (!element) return;
    const measure = () => setCut(element.scrollHeight > element.clientHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);

  const clamped = (
    <span ref={setElement} className={`line-clamp-2 min-w-0 break-words ${className}`}>
      {text}
    </span>
  );
  if (!cut) return clamped;
  return (
    <Dialog
      title={label}
      trigger={
        <button
          type="button"
          aria-haspopup="dialog"
          className="block w-full cursor-pointer border-0 bg-transparent p-0 text-left font-[inherit] text-[inherit] hover:underline"
        >
          {clamped}
        </button>
      }
    >
      {/* biome-ignore lint/a11y/useSemanticElements: a labelled scroll region */}
      <div
        role="region"
        aria-label={label}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a keyboard user must be able to scroll the text
        tabIndex={0}
        className="overlay-scroll max-h-[60dvh] whitespace-pre-wrap break-words pr-2"
      >
        {text}
      </div>
      <DialogClose asChild>
        <Button className="self-end">
          <X aria-hidden size={16} strokeWidth={1.75} />
          Close
        </Button>
      </DialogClose>
    </Dialog>
  );
}
