/** A service's name as a small pill, with its score when it has one. */
export function ServicePill({ name, score }: { name: string; score?: number }) {
  return (
    <span
      data-readiness={score === undefined ? undefined : ""}
      className="inline-flex h-6 items-center gap-1 rounded-pill bg-sunken px-3 text-caption font-semibold"
    >
      {name}
      {score !== undefined && <span className="font-mono text-ink-muted">{score}</span>}
    </span>
  );
}
