import { AlertCircle } from "lucide-react";
import type { Problems } from "./use-draft";

/** Every issue of the draft, each node's linking to the node, and the server's refusals marked as such; focusable so Save can bring it up. */
export function ProblemsList({
  problems,
  refused,
  onPick,
  ref,
}: {
  problems: Problems;
  refused: string[];
  onPick: (nodeId: string) => void;
  ref?: React.Ref<HTMLElement>;
}) {
  const total = problems.count + refused.length;
  if (total === 0) return null;
  return (
    <section
      ref={ref}
      aria-label="Problems"
      tabIndex={-1}
      className="nokey sticky bottom-0 flex flex-col gap-2 rounded-md bg-raised p-4 shadow-raised"
    >
      <h2 className="m-0 flex items-center gap-2 text-label text-danger-text">
        <AlertCircle aria-hidden size={16} />
        {`${total} ${total === 1 ? "problem keeps" : "problems keep"} this version from saving`}
      </h2>
      <ul className="m-0 flex max-h-40 list-none flex-col gap-1 overflow-y-auto p-0">
        {[...problems.nodes].flatMap(([id, list]) =>
          list.map((p) => (
            <li
              key={`${id}.${p.field}.${p.message}`}
              className="flex flex-wrap items-baseline gap-x-2"
            >
              <button
                type="button"
                className="cursor-pointer border-0 bg-transparent p-0 font-mono text-caption text-ink underline underline-offset-2"
                onClick={() => onPick(id)}
              >
                {p.field ? `${id}.${p.field}` : id}
              </button>
              <span className="text-caption text-ink">{p.message}</span>
            </li>
          )),
        )}
        {[...problems.edges].flatMap(([key, list]) =>
          list.map((message) => (
            <li key={`${key}.${message}`} className="flex flex-wrap items-baseline gap-x-2">
              <span className="font-mono text-caption text-ink">{key}</span>
              <span className="text-caption text-ink">{message}</span>
            </li>
          )),
        )}
        {problems.other.map((message) => (
          <li key={message} className="text-caption text-ink">
            {message}
          </li>
        ))}
        {refused.map((line) => (
          <li key={line} className="text-caption text-ink">
            {line} <span className="text-ink-faint">(refused by the server)</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
