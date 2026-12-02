/** "Too many attempts. Try again in N seconds." from a 429 reply. */
export async function waitMessage(res: { json(): Promise<unknown> }): Promise<string> {
  const body = (await res.json().catch(() => null)) as { retryAfterSeconds?: number } | null;
  const seconds = Math.max(1, Math.ceil(body?.retryAfterSeconds ?? 1));
  return `Too many attempts. Try again in ${seconds} ${seconds === 1 ? "second" : "seconds"}.`;
}
