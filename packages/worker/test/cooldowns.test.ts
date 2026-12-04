import { describe, expect, test } from "bun:test";
import { createLogger } from "@willy/shared/log";
import { type CooldownEvent, createCooldowns } from "../src/cooldowns";

const T0 = Date.parse("2026-12-02T14:00:00Z");

function setup(random = 0.5) {
  let clock = T0;
  const events: CooldownEvent[] = [];
  const lines: string[] = [];
  const cooldowns = createCooldowns({
    now: () => clock,
    random: () => random,
    onStart: (e) => events.push(e),
    log: createLogger({ service: "willy-worker", write: (l) => lines.push(l) }),
  });
  const cooledFor = (capability = "search:tavily") =>
    (cooldowns.until(capability)?.getTime() ?? clock) - clock;
  const expire = (capability = "search:tavily") => {
    clock = (cooldowns.until(capability)?.getTime() ?? clock) + 1;
    expect(cooldowns.isCooling(capability)).toBe(false);
  };
  const advance = (ms: number) => {
    clock += ms;
  };
  const messages = () => lines.map((l) => (JSON.parse(l) as { msg: string }).msg);
  return { cooldowns, events, cooledFor, expire, advance, messages, now: () => clock };
}

describe("cooldowns", () => {
  test("the first start cools for one minute and consecutive starts double up to one hour", () => {
    const { cooldowns, cooledFor, expire } = setup();
    const seen: number[] = [];
    for (let i = 0; i < 8; i++) {
      cooldowns.start("search:tavily");
      expect(cooldowns.isCooling("search:tavily")).toBe(true);
      seen.push(cooledFor());
      expire();
    }
    expect(seen).toEqual([
      60_000, 120_000, 240_000, 480_000, 960_000, 1_920_000, 3_600_000, 3_600_000,
    ]);
  });

  test("jitter spans 48 to 72 seconds on the first start", () => {
    const low = setup(0);
    low.cooldowns.start("search:tavily");
    expect(low.cooledFor()).toBe(48_000);
    const high = setup(1);
    high.cooldowns.start("search:tavily");
    expect(high.cooledFor()).toBe(72_000);
  });

  test("a retryAfter is honoured exactly and does not use the backoff", () => {
    const { cooldowns, cooledFor, now } = setup(0);
    cooldowns.start("search:tavily", { retryAfter: new Date(now() + 5 * 60_000) });
    expect(cooledFor()).toBe(5 * 60_000);
  });

  test("a retryAfter in the past falls back to the backoff", () => {
    const { cooldowns, cooledFor, now } = setup();
    cooldowns.start("search:tavily", { retryAfter: new Date(now() - 1000) });
    expect(cooledFor()).toBe(60_000);
  });

  test("a retryAfter beyond 24 hours is cut to 24 hours", () => {
    const { cooldowns, cooledFor, now } = setup();
    cooldowns.start("search:tavily", { retryAfter: new Date(now() + 3 * 86_400_000) });
    expect(cooledFor()).toBe(86_400_000);
  });

  test("success ends the cooldown and resets the backoff to one minute", () => {
    const { cooldowns, cooledFor, expire, messages } = setup();
    cooldowns.start("search:tavily");
    expire();
    cooldowns.start("search:tavily");
    expect(cooledFor()).toBe(120_000);
    cooldowns.succeeded("search:tavily");
    expect(cooldowns.isCooling("search:tavily")).toBe(false);
    expect(cooldowns.until("search:tavily")).toBeNull();
    cooldowns.start("search:tavily");
    expect(cooledFor()).toBe(60_000);
    expect(messages()).toEqual([
      "cooldown started",
      "cooldown ended",
      "cooldown started",
      "cooldown ended",
      "cooldown started",
    ]);
  });

  test("starting while already cooling changes nothing and reports nothing", () => {
    const { cooldowns, cooledFor, events, advance, now } = setup();
    cooldowns.start("search:tavily");
    advance(10_000);
    cooldowns.start("search:tavily", { retryAfter: new Date(now() + 3_600_000) });
    expect(cooledFor()).toBe(50_000);
    expect(events).toHaveLength(1);
  });

  test("each cooldown reports once: start, expire, start again calls onStart twice", () => {
    const { cooldowns, events, expire, now } = setup();
    cooldowns.start("llm:gemini", { rejectedKey: true });
    cooldowns.start("llm:gemini");
    expire("llm:gemini");
    expect(cooldowns.isCooling("llm:gemini")).toBe(false);
    cooldowns.start("llm:gemini");
    expect(events).toEqual([
      { capability: "llm:gemini", until: new Date(T0 + 60_000), rejectedKey: true },
      { capability: "llm:gemini", until: new Date(now() + 120_000), rejectedKey: false },
    ]);
  });

  test("a quiet cooldown cools the capability without an event", () => {
    const { cooldowns, events } = setup();
    cooldowns.start("search:web", { quiet: true });
    expect(cooldowns.isCooling("search:web")).toBe(true);
    expect(events).toEqual([]);
  });

  test("an expired cooldown is logged as ended once and other capabilities are unaffected", () => {
    const { cooldowns, expire, messages } = setup();
    cooldowns.start("search:tavily");
    expect(cooldowns.isCooling("llm:gemini")).toBe(false);
    expire();
    expect(cooldowns.isCooling("search:tavily")).toBe(false);
    cooldowns.succeeded("search:tavily");
    expect(messages()).toEqual(["cooldown started", "cooldown ended"]);
  });
});
