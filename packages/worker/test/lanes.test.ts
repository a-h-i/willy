import { describe, expect, test } from "bun:test";
import { LANE_DEFAULTS, parseLaneLimits, UNLIMITED } from "../src/lanes";

describe("parseLaneLimits", () => {
  test("defaults are 10, 1, 2 and 4", () => {
    expect(parseLaneLimits({})).toEqual({
      deterministic: 10,
      local_llm: 1,
      remote_llm: 2,
      metered_api: 4,
    });
    expect(LANE_DEFAULTS).toEqual(parseLaneLimits({}));
  });

  test("the shared defaults cannot be changed", () => {
    expect(Object.isFrozen(LANE_DEFAULTS)).toBe(true);
    const limits = parseLaneLimits({});
    limits.local_llm = 9;
    expect(LANE_DEFAULTS.local_llm).toBe(1);
    expect(parseLaneLimits({}).local_llm).toBe(1);
  });

  test("-1 is 500", () => {
    expect(parseLaneLimits({ WILLY_WORKER_REMOTE_LLM_MAX_PARALLEL: "-1" }).remote_llm).toBe(
      UNLIMITED,
    );
    expect(UNLIMITED).toBe(500);
  });

  test("0 is off", () => {
    expect(parseLaneLimits({ WILLY_WORKER_METERED_API_MAX_PARALLEL: "0" }).metered_api).toBe(0);
  });

  test("700 is kept", () => {
    expect(parseLaneLimits({ WILLY_WORKER_DETERMINISTIC_MAX_PARALLEL: "700" }).deterministic).toBe(
      700,
    );
  });

  test("an empty value uses the default", () => {
    expect(parseLaneLimits({ WILLY_WORKER_LOCAL_LLM_MAX_PARALLEL: "" }).local_llm).toBe(1);
  });

  test.each(["-2", "1.5", "abc", "0x10", "1e2", " 3 ", "+3", "3.0", "--1"])(
    "%s refuses to start naming the variable",
    (value) => {
      expect(() => parseLaneLimits({ WILLY_WORKER_LOCAL_LLM_MAX_PARALLEL: value })).toThrow(
        "WILLY_WORKER_LOCAL_LLM_MAX_PARALLEL",
      );
    },
  );
});
