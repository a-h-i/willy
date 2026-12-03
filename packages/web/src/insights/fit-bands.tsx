import type { FitBandRow } from "@willy/shared";
import { tooFew } from "./format";

const LABEL = { under_60: "under 60", "60_79": "60 to 79", "80_plus": "80 and up" } as const;
const BAR_MAX = 24;

/** The pixel height of a band's bar: its won share of contacted, at least 2. */
function barHeight({ won, contacted }: FitBandRow): number {
  return contacted === 0 ? 2 : Math.max(2, Math.round((won / contacted) * BAR_MAX));
}

/** Won over contacted for each score band, as three small bars. */
export function FitBands({ bands }: { bands: FitBandRow[] }) {
  const label = bands.map((b) => `${LABEL[b.band]}, ${b.won} of ${b.contacted}`).join("; ");
  return (
    <div
      role="img"
      aria-label={`Won rate by fit score: ${label}`}
      className="flex h-11 items-end gap-2"
    >
      {bands.map((b) => (
        <div key={b.band} className="flex flex-col items-center gap-1">
          <div
            data-bar
            className={`w-5 rounded-t-sm ${tooFew(b.contacted) ? "bg-ink-faint" : "bg-ink-muted"}`}
            style={{ height: `${barHeight(b)}px` }}
          />
          <span
            className={`font-mono text-caption ${tooFew(b.contacted) ? "text-ink-faint" : "text-ink-muted"}`}
          >
            {b.won}/{b.contacted}
          </span>
        </div>
      ))}
    </div>
  );
}
