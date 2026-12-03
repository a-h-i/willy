import { twoDecimals } from "../format";

/** A service's name with its fit score; without a score it shows the name alone. */
export function ServicePill({ name, score }: { name: string; score?: number }) {
  return (
    <span
      className={`inline-flex h-6 items-center gap-2 rounded-pill bg-sunken ${score === undefined ? "px-3" : "pr-1 pl-3"} text-caption font-semibold`}
    >
      {name}
      {score !== undefined && (
        <span className="inline-grid h-5 min-w-7 place-items-center rounded-pill bg-accent px-1.5 font-mono text-caption font-medium text-accent-ink">
          {twoDecimals(score)}
        </span>
      )}
    </span>
  );
}
