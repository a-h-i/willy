import { type ReactNode, useId } from "react";

/** A group of checkboxes with a legend and an error under it. */
export function CheckboxGroup({
  legend,
  options,
  selected,
  onChange,
  error,
}: {
  legend: string;
  options: { value: string; label: ReactNode }[];
  selected: string[];
  onChange: (next: string[]) => void;
  error?: string;
}) {
  const errorId = useId();
  const row = "flex items-center gap-3 rounded-md px-2 py-1.5 hover:bg-raised";
  return (
    <fieldset
      className="m-0 flex flex-col gap-1 border-0 p-0"
      aria-describedby={error ? errorId : undefined}
    >
      <legend className="mb-1 text-label text-ink">{legend}</legend>
      {options.map((o) => (
        <label key={o.value} className={row}>
          <input
            type="checkbox"
            className="size-4 accent-[var(--accent)]"
            checked={selected.includes(o.value)}
            onChange={(e) =>
              onChange(
                e.target.checked ? [...selected, o.value] : selected.filter((v) => v !== o.value),
              )
            }
          />
          {o.label}
        </label>
      ))}
      {error && (
        <p id={errorId} className="m-0 text-caption text-danger-text">
          {error}
        </p>
      )}
    </fieldset>
  );
}
