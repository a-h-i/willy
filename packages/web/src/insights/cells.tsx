import type { Median } from "@willy/shared";
import { days, percent, points, tooFew } from "./format";
import { Cell, useLow } from "./table";

const NUM = "font-mono text-evidence font-medium";
const SUB = "font-mono text-caption text-ink-muted";
const GREY = "opacity-55";

/** A count, a bar of its share of `of`, and the conversion from the previous step `from`. */
export function FunnelCell({
  count,
  of,
  from,
}: {
  count: number;
  of: number;
  from: number | null;
}) {
  const low = useLow();
  const share = of === 0 ? 0 : Math.min(100, (100 * count) / of);
  return (
    <Cell>
      <div className={`flex min-w-20 flex-col gap-1 ${low ? GREY : ""}`}>
        <span className={NUM}>{count}</span>
        <div className="h-1 rounded-pill bg-sunken">
          <div className="h-full rounded-pill bg-ink-muted" style={{ width: `${share}%` }} />
        </div>
        {from !== null && (
          <span className={`${SUB} ${tooFew(from) && !low ? GREY : ""}`}>
            {percent(count, from)}
          </span>
        )}
      </div>
    </Cell>
  );
}

/** A rate over `of` with its count, greyed under the sample size. */
export function RateCell({ n, of }: { n: number; of: number }) {
  const grey = useLow() || tooFew(of);
  return (
    <Cell>
      <div className={`flex flex-col ${grey ? GREY : ""}`}>
        <span className={NUM}>{percent(n, of)}</span>
        <span className={SUB}>
          {n}/{of}
        </span>
      </div>
    </Cell>
  );
}

export function CountCell({ value }: { value: number }) {
  const low = useLow();
  return (
    <Cell>
      <span className={`${NUM} ${low ? GREY : ""}`}>{value}</span>
    </Cell>
  );
}

/** A median in days with a note, greyed when taken over fewer leads than the sample size. */
export function MedianCell({ median, note }: { median: Median; note: string }) {
  const grey = useLow() || tooFew(median.of);
  return (
    <Cell>
      <div className={`flex flex-col ${grey ? GREY : ""}`}>
        <span className={NUM}>{days(median.days)}</span>
        <span className={SUB}>{note}</span>
      </div>
    </Cell>
  );
}

const TONE = {
  up: "text-delta-up",
  down: "text-delta-down",
  flat: "text-ink-muted",
} as const;

/** A difference in points, coloured by direction. */
export function DeltaCell({ pts, low }: { pts: number | null; low?: boolean }) {
  const grey = useLow() || low;
  const { text, tone } = points(pts);
  return (
    <Cell>
      <span className={`${NUM} ${TONE[tone]} ${grey ? GREY : ""}`}>{text}</span>
    </Cell>
  );
}
