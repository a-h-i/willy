import { Tooltip } from "./tooltip";

/** A short label in a pill; with a title it is focusable and names its source on hover and focus. */
export function TagChip({ label, title }: { label: string; title?: string }) {
  const chip = (
    <span
      tabIndex={title === undefined ? undefined : 0}
      className="inline-flex h-6 items-center rounded-pill bg-sunken px-3 text-caption font-semibold text-ink"
    >
      {label}
    </span>
  );
  return title === undefined ? chip : <Tooltip label={title}>{chip}</Tooltip>;
}
