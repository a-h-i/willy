import { describe, expect, test } from "bun:test";
import {
  createLimiter,
  nextLocalMidnight,
  nextMidnightPacific,
  nextMidnightUtc,
} from "../src/net/limits";
import { QuotaExhausted } from "../src/quota";

const signal = new AbortController().signal;

/** A clock that only moves when the limiter waits. */
function fakeClock(start = new Date(2026, 11, 2, 9, 0, 0)) {
  let ms = start.getTime();
  const waits: number[] = [];
  return {
    now: () => new Date(ms),
    wait: async (delay: number) => {
      waits.push(delay);
      ms += delay;
    },
    waits,
  };
}

describe("createLimiter", () => {
  test("rpm 60 spaces two starts 1 000 ms apart", async () => {
    const clock = fakeClock();
    const starts: number[] = [];
    const limiter = createLimiter({
      capability: "search:tavily",
      rpm: 60,
      rpd: null,
      resetAt: nextLocalMidnight,
      now: clock.now,
      wait: clock.wait,
    });

    for (let i = 0; i < 2; i++) {
      await limiter.acquire(signal);
      starts.push(clock.now().getTime());
    }

    expect((starts[1] ?? 0) - (starts[0] ?? 0)).toBe(1000);
  });

  test("the start after the rpd-th throws QuotaExhausted with the reset time and makes no request", async () => {
    const clock = fakeClock();
    const limiter = createLimiter({
      capability: "search:tavily",
      rpm: null,
      rpd: 2,
      resetAt: nextLocalMidnight,
      now: clock.now,
      wait: clock.wait,
    });
    let requests = 0;
    const request = async () => {
      await limiter.acquire(signal);
      requests++;
    };

    await request();
    await request();
    const err = await request().catch((e: unknown) => e);

    expect(err).toBeInstanceOf(QuotaExhausted);
    expect((err as QuotaExhausted).capability).toBe("search:tavily");
    expect((err as QuotaExhausted).opts.retryAfter).toEqual(new Date(2026, 11, 3, 0, 0, 0));
    expect(requests).toBe(2);
  });

  test("a new day allows rpd starts again", async () => {
    let now = new Date(2026, 11, 2, 23, 0, 0);
    const limiter = createLimiter({
      capability: "search:tavily",
      rpm: null,
      rpd: 1,
      resetAt: nextLocalMidnight,
      now: () => now,
    });
    await limiter.acquire(signal);
    now = new Date(2026, 11, 3, 0, 0, 1);

    await expect(limiter.acquire(signal)).resolves.toBeUndefined();
  });

  test("an aborted wait rejects", async () => {
    const limiter = createLimiter({
      capability: "search:tavily",
      rpm: 1,
      rpd: null,
      resetAt: nextLocalMidnight,
    });
    const ctl = new AbortController();
    await limiter.acquire(ctl.signal);
    const second = limiter.acquire(ctl.signal);
    setTimeout(() => ctl.abort(new Error("stopping")), 20);

    await expect(second).rejects.toThrow("stopping");
  });
});

describe("nextLocalMidnight", () => {
  test("is the coming local midnight", () => {
    expect(nextLocalMidnight(new Date(2026, 11, 31, 23, 59))).toEqual(new Date(2027, 0, 1));
    expect(nextLocalMidnight(new Date(2026, 11, 2, 0, 0))).toEqual(new Date(2026, 11, 3));
  });
});

describe("nextMidnightPacific", () => {
  test("is the coming midnight in Los Angeles, in winter and in summer time", () => {
    expect(nextMidnightPacific(new Date("2026-12-02T20:00:00Z")).toISOString()).toBe(
      "2026-12-03T08:00:00.000Z",
    );
    expect(nextMidnightPacific(new Date("2026-07-02T20:00:00Z")).toISOString()).toBe(
      "2026-07-03T07:00:00.000Z",
    );
  });

  test("the instant after midnight Pacific is the next day's midnight", () => {
    expect(nextMidnightPacific(new Date("2026-12-03T08:00:00Z")).toISOString()).toBe(
      "2026-12-04T08:00:00.000Z",
    );
    expect(nextMidnightPacific(new Date("2026-12-03T07:59:59Z")).toISOString()).toBe(
      "2026-12-03T08:00:00.000Z",
    );
  });

  test("a day with a clock change is 23 or 25 hours long", () => {
    expect(nextMidnightPacific(new Date("2026-03-08T09:00:00Z")).toISOString()).toBe(
      "2026-03-09T07:00:00.000Z",
    );
    expect(nextMidnightPacific(new Date("2026-11-01T08:00:00Z")).toISOString()).toBe(
      "2026-11-02T08:00:00.000Z",
    );
  });
});

test("nextMidnightUtc is the coming 00:00 UTC", () => {
  expect(nextMidnightUtc(new Date("2026-12-04T23:59:59Z")).toISOString()).toBe(
    "2026-12-05T00:00:00.000Z",
  );
  expect(nextMidnightUtc(new Date("2026-12-05T00:00:00Z")).toISOString()).toBe(
    "2026-12-06T00:00:00.000Z",
  );
});
