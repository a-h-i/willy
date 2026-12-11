import type { RunStateView } from "@willy/shared/engine";

export type ChipState = RunStateView | "pending" | "skipped" | "failed";

const CHIP =
  "inline-flex h-6 flex-none items-center rounded-pill px-3 text-caption font-semibold ring-1 ring-inset";
const QUIET = `${CHIP} text-ink-muted ring-line-strong`;
const STYLES: Record<ChipState, string> = {
  running: `${CHIP} text-state-running ring-state-running`,
  waiting: `${CHIP} text-state-waiting ring-state-waiting`,
  failed: `${CHIP} text-state-failed ring-state-failed`,
  done: `${CHIP} text-ink ring-line-strong`,
  queued: QUIET,
  pending: QUIET,
  skipped: QUIET,
  stopped: QUIET,
};

/** A pill naming the state of a run or of one of its nodes. */
export function RunStateChip({ state }: { state: ChipState }) {
  return <span className={STYLES[state]}>{state}</span>;
}
