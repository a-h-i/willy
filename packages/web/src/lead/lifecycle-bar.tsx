import type { LeadStatus, LifecycleSegment, UserStatus } from "@willy/shared";
import { STATUS_FILL, STATUS_INK, STATUS_WORDS } from "../ui/status-chip";

const CAN_GO_COLD: ReadonlySet<LeadStatus> = new Set(["ready", "contacted", "replied", "talking"]);

const SEGMENT =
  "flex h-10 min-w-18 items-center justify-between gap-2 rounded-pill pr-2 pl-4 text-label";

/** The states a lead has been in, wide by their days, with the next likely one hatched, and a caption on the current one. */
export function LifecycleBar({
  segments,
  next,
  probablyCold,
  days,
}: {
  segments: LifecycleSegment[];
  next?: UserStatus;
  probablyCold: boolean;
  days: number;
}) {
  const current = segments.find((s) => s.current);
  const showNext = next && !segments.some((s) => s.status === next);
  return (
    <section aria-label="Lifecycle" className="flex flex-col gap-2">
      <ol className="m-0 flex list-none flex-wrap gap-1 p-0">
        {segments.map((s) => (
          <li
            key={s.status}
            aria-current={s.current ? "step" : undefined}
            className={`${SEGMENT} ${STATUS_INK[s.status]} ${s.current ? "shadow-[0_0_0_2px_var(--surface),0_0_0_4px_var(--ink)]" : ""}`}
            style={{ flex: `${Math.max(s.days, 1)} 1 0`, background: STATUS_FILL[s.status] }}
          >
            {STATUS_WORDS[s.status]}
            <span className="inline-grid h-7 place-items-center rounded-pill bg-on-pastel/15 px-2 font-mono text-caption font-medium">
              {s.days} d
            </span>
          </li>
        ))}
        {showNext && (
          <li className={`${SEGMENT} hatch bg-raised text-ink-muted`} style={{ flex: "3 1 0" }}>
            {STATUS_WORDS[next]}
            <span className="sr-only"> (next likely)</span>
          </li>
        )}
      </ol>
      {current && (
        <p
          className={`m-0 text-caption ${probablyCold ? "text-flag-probably-cold" : "text-ink-muted"}`}
        >
          {`${current.days} ${current.days === 1 ? "day" : "days"} in ${STATUS_WORDS[current.status]}`}
          {CAN_GO_COLD.has(current.status) &&
            ` · flagged probably cold after ${days} days without an entry or a move`}
        </p>
      )}
    </section>
  );
}
