const MIN_SPACING_MS = 1000;

const nextSlot = new Map<string, number>();

const wait = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

/** Queues callers per host so request starts are at least one second apart; waiting is abortable. */
export async function limitHost(host: string, signal: AbortSignal, spacingMs = MIN_SPACING_MS) {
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
