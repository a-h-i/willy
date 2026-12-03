import { hashKey, type QueryClient, type QueryKey } from "@tanstack/react-query";

const WINDOW_MS = 2_000;

type Options = { exact?: boolean; refetchType?: "active" | "none" };

interface Slot {
  last: number;
  timer: ReturnType<typeof setTimeout> | null;
  opts: Options | undefined;
}

const slots = new WeakMap<QueryClient, Map<string, Slot>>();

function slotsOf(queryClient: QueryClient): Map<string, Slot> {
  let byKey = slots.get(queryClient);
  if (!byKey) {
    byKey = new Map();
    slots.set(queryClient, byKey);
  }
  return byKey;
}

function run(queryClient: QueryClient, queryKey: QueryKey, slot: Slot): void {
  slot.last = Date.now();
  slot.timer = null;
  void queryClient.invalidateQueries({ queryKey, ...slot.opts });
}

/** Invalidates `queryKey` at most once per 2 seconds; calls inside the window collapse into one at its end. */
export function invalidateThrottled(
  queryClient: QueryClient,
  queryKey: QueryKey,
  opts?: Options,
): void {
  const byKey = slotsOf(queryClient);
  const hash = hashKey(queryKey);
  const slot = byKey.get(hash) ?? { last: Number.NEGATIVE_INFINITY, timer: null, opts };
  byKey.set(hash, slot);
  slot.opts = opts;
  if (slot.timer) return;
  const wait = slot.last + WINDOW_MS - Date.now();
  if (wait <= 0) run(queryClient, queryKey, slot);
  else slot.timer = setTimeout(() => run(queryClient, queryKey, slot), wait);
}

/** Refetches every active query through the throttle and marks the inactive ones stale. */
export function invalidateAll(queryClient: QueryClient): void {
  for (const query of queryClient.getQueryCache().findAll({ type: "active" })) {
    invalidateThrottled(queryClient, query.queryKey, { exact: true });
  }
  void queryClient.invalidateQueries({ type: "inactive", refetchType: "none" });
}
