import { abortableWait as wait } from "@willy/harness";

const MIN_SPACING_MS = 1000;

const nextSlot = new Map<string, number>();

/** Queues callers per host so request starts are at least one second apart; waiting is abortable; a spacing of 0 neither waits nor holds a slot. */
export async function limitHost(host: string, signal: AbortSignal, spacingMs = MIN_SPACING_MS) {
  if (spacingMs <= 0) return signal.throwIfAborted();
  const now = Date.now();
  for (const [h, at] of nextSlot) if (at <= now) nextSlot.delete(h);
  const slot = Math.max(now, nextSlot.get(host) ?? 0);
  nextSlot.set(host, slot + spacingMs);
  try {
    await wait(slot - now, signal);
  } catch (err) {
    if (nextSlot.get(host) === slot + spacingMs) nextSlot.set(host, slot);
    throw err;
  }
}
