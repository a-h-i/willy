import { createContext, type ReactNode, useContext } from "react";
import { Card } from "../ui/card";

/** A card with a scrolling table whose head cells are `head`. */
export function InsightsTable({
  label,
  head,
  children,
}: {
  label: string;
  head: string[];
  children: ReactNode;
}) {
  return (
    <Card className="relative overflow-x-auto" tabIndex={0} aria-label={`${label} table`}>
      <table aria-label={label} className="w-full min-w-220 border-collapse">
        <thead>
          <tr>
            {head.map((name, i) => (
              <th
                // biome-ignore lint/suspicious/noArrayIndexKey: head names can repeat; the list is fixed
                key={`${i}-${name}`}
                scope="col"
                className="px-3 pb-3 text-left text-caption font-semibold whitespace-nowrap text-ink-muted first:pl-0"
              >
                {name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </Card>
  );
}

const LowContext = createContext(false);

/** Whether the row around a cell is `low`. */
export function useLow() {
  return useContext(LowContext);
}

/** A table row; a `low` row greys the cells' figures and its name greys itself. */
export function InsightsRow({ low, children }: { low?: boolean; children: ReactNode }) {
  return (
    <LowContext value={Boolean(low)}>
      <tr>{children}</tr>
    </LowContext>
  );
}

export function TooFewTag() {
  return (
    <span className="inline-flex h-5.5 items-center rounded-pill px-2 text-caption font-semibold whitespace-nowrap text-ink-muted inset-ring inset-ring-line-strong">
      too few to tell
    </span>
  );
}

const CELL = "border-t border-line p-3 align-middle first:pl-0";

/** A row's name, as its row header, tagged when the row is `low`; `muted` sets it in italics, `note` under it. */
export function NameCell({
  name,
  low,
  mono,
  muted,
  note,
  icon,
}: {
  name: string;
  low?: boolean;
  mono?: boolean;
  muted?: boolean;
  note?: string;
  icon?: ReactNode;
}) {
  return (
    <th scope="row" className={`${CELL} text-left`}>
      <div className="flex flex-col gap-1">
        <div className="flex items-center gap-2">
          <span
            className={`text-body font-semibold ${mono ? "font-mono" : ""} ${muted ? "italic" : ""} ${low ? "text-ink-faint" : muted ? "text-ink-muted" : ""}`}
          >
            {name}
          </span>
          {icon}
          {low && <TooFewTag />}
        </div>
        {note && <span className="text-caption font-normal text-ink-muted">{note}</span>}
      </div>
    </th>
  );
}

export function Cell({ children }: { children: ReactNode }) {
  return <td className={CELL}>{children}</td>;
}
