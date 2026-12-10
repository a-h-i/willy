import { describe, expect, test } from "bun:test";
import { type LaneName, laneClaim, laneOf, planLanes } from "../src/lanes";

const limits = { deterministic: 10, local_llm: 1, remote_llm: 2, metered_api: 4 };
const toolLanes = new Map<string, LaneName>([
  ["tool:httpx", "deterministic"],
  ["tool:search", "metered_api"],
]);

describe("laneOf", () => {
  test("a tool sits in its declared lane, a model in its provider's lane, anything else is deterministic", () => {
    expect(laneOf("tool:httpx", toolLanes)).toBe("deterministic");
    expect(laneOf("tool:search", toolLanes)).toBe("metered_api");
    expect(laneOf("job:ping", toolLanes)).toBe("deterministic");
    expect(laneOf("llm:ollama:qwen3:32b", toolLanes)).toBe("local_llm");
    expect(laneOf("llm:ollama", toolLanes)).toBe("local_llm");
    expect(laneOf("llm:gemini:gemini-2.5-flash", toolLanes)).toBe("remote_llm");
    expect(laneOf("llm:ollamax:m", toolLanes)).toBe("remote_llm");
  });

  test("a cred: or search: capability has no lane rule of its own", () => {
    expect(laneOf("cred:github", toolLanes)).toBe("deterministic");
    expect(laneOf("search:tavily", toolLanes)).toBe("deterministic");
  });
});

describe("planLanes", () => {
  const caps = ["job:ping", "tool:search", "llm:ollama:m", "llm:gemini:m"];

  test("an off lane's capabilities are not declared and it is listed with limit 0 and none", () => {
    const plan = planLanes(caps, { ...limits, remote_llm: 0 }, toolLanes);
    expect(plan.lanes.map((l) => l.lane)).toEqual([
      "deterministic",
      "local_llm",
      "remote_llm",
      "metered_api",
    ]);
    expect(plan.lanes[2]).toEqual({ lane: "remote_llm", limit: 0, capabilities: [] });
    expect(plan.declared).not.toContain("llm:gemini:m");
    expect(plan.declared).toContain("llm:ollama:m");
  });

  test("a metered tool is not declared when the metered lane is off", () => {
    const plan = planLanes(caps, { ...limits, metered_api: 0 }, toolLanes);
    expect(plan.declared).not.toContain("tool:search");
  });

  test("with deterministic off its capabilities are not declared", () => {
    const plan = planLanes(caps, { ...limits, deterministic: 0 }, toolLanes);
    expect(plan.declared).not.toContain("job:ping");
    expect(plan.lanes[0]).toEqual({ lane: "deterministic", limit: 0, capabilities: [] });
  });
});

describe("laneClaim", () => {
  const plan = planLanes(
    ["job:ping", "tool:httpx", "tool:search", "llm:ollama:m", "llm:gemini:m"],
    limits,
    toolLanes,
  );
  const none = () => false;

  test("a lane wants its own capabilities and offers every other lane's with them", () => {
    expect(laneClaim(plan, "deterministic", none)).toEqual({
      want: ["job:ping", "tool:httpx"],
      with: ["llm:ollama:m", "llm:gemini:m", "tool:search"],
    });
    expect(laneClaim(plan, "local_llm", none)).toEqual({
      want: ["llm:ollama:m"],
      with: ["job:ping", "tool:httpx", "llm:gemini:m", "tool:search"],
    });
  });

  test("a hidden capability is left out of want and of with", () => {
    const hidden = (c: string) => c === "tool:httpx";
    expect(laneClaim(plan, "deterministic", hidden).want).toEqual(["job:ping"]);
    expect(laneClaim(plan, "metered_api", hidden).with).not.toContain("tool:httpx");
  });

  test("a lane whose capabilities are all hidden wants nothing", () => {
    expect(laneClaim(plan, "metered_api", (c) => c === "tool:search").want).toEqual([]);
  });
});
