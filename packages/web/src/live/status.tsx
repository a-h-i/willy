import { useState } from "react";
import { Tooltip } from "../ui/tooltip";
import { useLive } from "./provider";
import type { LiveState } from "./subscriptions";

const SHOWN: Record<LiveState, { text: string; hint: string; dot: string }> = {
  live: { text: "Live", hint: "Updates as they happen", dot: "bg-live-on" },
  reconnecting: { text: "Reconnecting…", hint: "Reconnecting…", dot: "bg-live-waiting" },
  off: {
    text: "Not live — updates when you return to the tab",
    hint: "Not live — updates when you return to the tab",
    dot: "bg-ink-faint",
  },
};

/** What to announce: Not live once it is reached, and Live when it returns after that; reconnects pass silently. */
function useAnnouncement(state: LiveState): string {
  const [said, setSaid] = useState("");
  const next =
    state === "off" ? SHOWN.off.text : state === "live" && said === SHOWN.off.text ? "Live" : said;
  if (next !== said) setSaid(next);
  return next;
}

/** The tab's live state as a coloured dot named in a tooltip; losing and regaining live are announced politely. */
export function LiveStatus() {
  const { state } = useLive();
  const { text, hint, dot } = SHOWN[state];
  const announcement = useAnnouncement(state);
  return (
    <div className="grid size-11 shrink-0 place-items-center">
      <Tooltip label={hint} side="right">
        <span
          // biome-ignore lint/a11y/noNoninteractiveTabindex: a focus target for the tooltip
          tabIndex={0}
          data-live-state={state}
          className="grid size-6 place-items-center rounded-pill"
        >
          <span aria-hidden className={`size-2 rounded-pill ${dot}`} />
          <span className="sr-only">{text}</span>
        </span>
      </Tooltip>
      <span role="status" className="sr-only">
        {announcement}
      </span>
    </div>
  );
}
