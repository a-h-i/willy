import { afterEach, expect, setSystemTime, test } from "bun:test";
import { limitHost } from "../src/net/rate-limit";
import { signal } from "./web-fakes";

afterEach(() => setSystemTime());

const settled = (p: Promise<void>, ms: number) =>
  Promise.race([p.then(() => true), Bun.sleep(ms).then(() => false)]);

test("with no spacing a request never waits, even after the clock is set back", async () => {
  await limitHost("clock-step.invalid", signal, 0);
  setSystemTime(new Date(Date.now() - 5 * 86_400_000));
  expect(await settled(limitHost("clock-step.invalid", signal, 0), 200)).toBe(true);
});

test("requests to one host start at least the spacing apart", async () => {
  const t0 = performance.now();
  await limitHost("spacing.invalid", signal, 100);
  await limitHost("spacing.invalid", signal, 100);
  expect(performance.now() - t0).toBeGreaterThanOrEqual(95);
});
