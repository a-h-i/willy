import { describe, expect, test } from "bun:test";
import {
  ClaimRequestSchema,
  ENGINE_PROTOCOL_VERSION,
  IdentifyRequestSchema,
} from "@willy/shared/engine";

const tool = (name: string, lane: "deterministic" | "metered_api" = "deterministic") => ({
  name,
  version: "1",
  description: `The ${name} tool.`,
  inputSchema: { type: "object" },
  sideEffect: false,
  lane,
});

const identify = {
  protocolVersion: ENGINE_PROTOCOL_VERSION,
  buildVersion: "0.2.0",
  instance: "box:4242",
  capabilities: ["net", "tool:enrich.dns", "tool:facts.github", "llm:ollama:qwen3:14b"],
  lanes: [
    { lane: "deterministic", limit: 10, capabilities: ["net", "tool:enrich.dns"] },
    { lane: "metered_api", limit: 4, capabilities: ["tool:facts.github"] },
    { lane: "local_llm", limit: 1, capabilities: ["llm:ollama:qwen3:14b"] },
  ],
  tools: [tool("enrich.dns"), tool("facts.github", "metered_api")],
};

function issues(input: unknown) {
  const result = IdentifyRequestSchema.safeParse(input);
  expect(result.success).toBe(false);
  return result.error?.issues.map((i) => ({ path: i.path, message: i.message })) ?? [];
}

describe("IdentifyRequestSchema v3", () => {
  test("is protocol version 3", () => {
    expect(ENGINE_PROTOCOL_VERSION).toBe(3);
  });

  test("accepts connectors and declared tools", () => {
    expect(IdentifyRequestSchema.parse(identify)).toEqual(identify);
  });

  test("accepts a declared tool that sits in no lane", () => {
    const idle = { ...identify, lanes: identify.lanes.slice(1) };
    expect(IdentifyRequestSchema.safeParse(idle).success).toBe(true);
  });

  test("refuses a request without tools", () => {
    const { tools: _, ...rest } = identify;
    expect(issues(rest).map((i) => i.path)).toEqual([["tools"]]);
  });

  test("refuses a duplicate tool name", () => {
    const twice = { ...identify, tools: [...identify.tools, tool("enrich.dns")] };
    expect(issues(twice)).toEqual([{ path: ["tools", 2, "name"], message: "duplicate tool" }]);
  });

  test("refuses a tool whose capability is not declared", () => {
    const extra = { ...identify, tools: [...identify.tools, tool("posts.feeds")] };
    expect(issues(extra)).toEqual([
      { path: ["tools", 2, "name"], message: "capability tool:posts.feeds not declared" },
    ]);
  });

  test("refuses a tool capability no declaration names", () => {
    const bare = { ...identify, capabilities: [...identify.capabilities, "tool:enrich.http"] };
    expect(issues(bare)).toEqual([{ path: ["capabilities", 4], message: "no tool declaration" }]);
  });

  test("refuses a tool that sits in a lane other than its own", () => {
    const moved = { ...identify, tools: [tool("enrich.dns", "metered_api"), identify.tools[1]] };
    expect(issues(moved)).toEqual([
      { path: ["tools", 0, "lane"], message: "tool sits in lane deterministic" },
    ]);
  });

  test("refuses a bad tool declaration under its index", () => {
    const bad = { ...identify, tools: [{ ...tool("enrich.dns"), name: "Dns" }, identify.tools[1]] };
    expect(issues(bad).map((i) => i.path)).toContainEqual(["tools", 0, "name"]);
  });

  test("keeps v2's lane rules", () => {
    const [deterministic, metered, local] = identify.lanes;
    const cases = [
      {
        lanes: [deterministic, { ...metered, lane: "deterministic" }, local],
        issue: { path: ["lanes", 1, "lane"], message: "duplicate lane" },
      },
      {
        lanes: [
          { ...deterministic, capabilities: ["net", "tool:enrich.dns", "dns"] },
          metered,
          local,
        ],
        issue: { path: ["lanes", 0, "capabilities", 2], message: "capability not declared" },
      },
      {
        lanes: [
          { ...deterministic, capabilities: ["net", "tool:enrich.dns", "net"] },
          metered,
          local,
        ],
        issue: { path: ["lanes", 0, "capabilities", 2], message: "duplicate capability" },
      },
      {
        lanes: [
          deterministic,
          metered,
          { ...local, capabilities: ["llm:ollama:qwen3:14b", "net"] },
        ],
        issue: {
          path: ["lanes", 2, "capabilities", 1],
          message: "capability also in lane deterministic",
        },
      },
    ];
    for (const { lanes, issue } of cases) {
      expect(issues({ ...identify, lanes })).toContainEqual(issue);
    }
  });

  test("refuses a NUL in the build version and the instance", () => {
    const bad = { ...identify, buildVersion: "0.2\u0000", instance: "box\u0000" };
    expect(issues(bad).map((i) => i.path)).toEqual([["buildVersion"], ["instance"]]);
  });
});

describe("ClaimRequestSchema", () => {
  test("a claim may want and carry as many capabilities as identify declares", () => {
    const caps = Array.from({ length: 1000 }, (_, i) => `llm:openai:m${i}`);
    expect(
      ClaimRequestSchema.safeParse({ want: caps, with: caps, max: 1, waitSeconds: 0 }).success,
    ).toBe(true);
  });
});
