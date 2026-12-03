export interface QueuedBuild {
  subject: string;
  itemIds: string[];
}

export interface RefreshQueue {
  add(subject: string, itemIds: string[]): void;
  next(): QueuedBuild | null;
  size(): number;
  waitMs(): number | null;
}

const DEFAULT_THROTTLE_MS = 2_000;
const THROTTLED = new Set(["leads", "queue", "pipelines", "workers", "sources"]);
const CARD_PREFIX = "card.";

const isThrottled = (subject: string) => THROTTLED.has(subject) || subject.startsWith("issues.");

/** The builds a request stands for: a card joins `leads`, `issues` is both states. */
function builds(subject: string, itemIds: string[]): QueuedBuild[] {
  if (subject.startsWith(CARD_PREFIX)) {
    return [{ subject: "leads", itemIds: [subject.slice(CARD_PREFIX.length), ...itemIds] }];
  }
  if (subject === "issues") {
    return ["issues.open", "issues.resolved"].map((s) => ({ subject: s, itemIds }));
  }
  return [{ subject, itemIds }];
}

/** Queued builds in first-request order, one per subject; throttled subjects wait `throttleMs` after their last build. */
export function refreshQueue(opts: { now: () => number; throttleMs?: number }): RefreshQueue {
  const throttleMs = opts.throttleMs ?? DEFAULT_THROTTLE_MS;
  const queued = new Map<string, Set<string>>();
  const builtAt = new Map<string, number>();

  const remaining = (subject: string): number => {
    const last = builtAt.get(subject);
    if (last === undefined || !isThrottled(subject)) return 0;
    return Math.max(0, last + throttleMs - opts.now());
  };

  return {
    add(subject, itemIds) {
      for (const build of builds(subject, itemIds)) {
        const ids = queued.get(build.subject) ?? new Set<string>();
        for (const id of build.itemIds) ids.add(id);
        queued.set(build.subject, ids);
      }
    },
    next() {
      for (const [subject, ids] of queued) {
        if (remaining(subject) > 0) continue;
        queued.delete(subject);
        if (isThrottled(subject)) builtAt.set(subject, opts.now());
        return { subject, itemIds: [...ids] };
      }
      return null;
    },
    size: () => queued.size,
    waitMs() {
      if (queued.size === 0) return null;
      return Math.min(...[...queued.keys()].map(remaining));
    },
  };
}
