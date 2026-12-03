import { describe, expect, test } from "bun:test";
import { type Capability, defineJob, JOBS } from "@willy/shared";
import { z } from "zod";
import {
  LANE_DEFAULTS,
  LOCAL_LLM_PROVIDERS,
  laneClaim,
  laneOf,
  parseLaneLimits,
  planLanes,
  spanningLanes,
  UNLIMITED,
} from "../src/lanes";

const limits = { deterministic: 10, local_llm: 1, remote_llm: 2, metered_api: 4 };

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

describe("laneOf", () => {
  test("classifies capabilities", () => {
    for (const c of ["net", "tool:httpx", "job:ping", "gpu", "llm"] as Capability[]) {
      expect(laneOf(c)).toBe("deterministic");
    }
    expect(laneOf("llm:ollama:qwen3:32b")).toBe("local_llm");
    expect(laneOf("llm:ollama")).toBe("local_llm");
    expect(laneOf("llm:gemini:gemini-2.5-flash")).toBe("remote_llm");
    expect(laneOf("llm:ollamax:m")).toBe("remote_llm");
    expect(laneOf("cred:github")).toBe("metered_api");
    expect(laneOf("search:tavily")).toBe("metered_api");
  });
});

describe("local providers", () => {
  test("LOCAL_LLM_PROVIDERS decides which llm providers run in local_llm", () => {
    expect(LOCAL_LLM_PROVIDERS.has("ollama")).toBe(true);
    for (const provider of LOCAL_LLM_PROVIDERS) {
      expect(laneOf(`llm:${provider}:m` as Capability)).toBe("local_llm");
      expect(laneOf(`llm:${provider}` as Capability)).toBe("local_llm");
    }
  });
});

describe("spanningLanes", () => {
  test("every job definition requires capabilities of at most one non-deterministic lane", () => {
    for (const job of Object.values(JOBS)) {
      expect(spanningLanes(job.requires).size).toBeLessThanOrEqual(1);
    }
  });

  test("wikidata_lookup names no non-deterministic lane", () => {
    expect(spanningLanes(JOBS.wikidata_lookup.requires).size).toBe(0);
  });

  test("feed_fetch names no non-deterministic lane", () => {
    expect(spanningLanes(JOBS.feed_fetch.requires).size).toBe(0);
  });

  test("hn_search names no non-deterministic lane", () => {
    expect(spanningLanes(JOBS.hn_search.requires).size).toBe(0);
  });

  test("search_tavily names only the metered lane", () => {
    expect([...spanningLanes(JOBS.search_tavily.requires)]).toEqual(["metered_api"]);
  });

  test("llm_extract requiring an ollama model names only the local lane", () => {
    const requires: Capability[] = [...JOBS.llm_extract.requires, "llm:ollama:qwen3:32b"];
    expect([...spanningLanes(requires)]).toEqual(["local_llm"]);
    expect([...spanningLanes([...JOBS.llm_extract.requires, "llm:gemini"])]).toEqual([
      "remote_llm",
    ]);
  });

  test("a definition needing a model and a keyed API is flagged", () => {
    const job = defineJob({
      type: "x",
      payload: z.object({}),
      result: z.object({}),
      requires: ["cred:github"],
      llmTask: "qualify",
    });
    expect(spanningLanes(job.requires).size).toBe(2);
    expect(spanningLanes(["llm:ollama:m", "llm:gemini:m"]).size).toBe(2);
  });

  test("an llm:<task> requirement counts as one llm class beside a lane", () => {
    expect(spanningLanes(["llm:qualify", "llm:gemini:m"] as Capability[]).size).toBe(2);
  });
});

describe("planLanes", () => {
  const caps: Capability[] = ["net", "llm:ollama:m", "llm:gemini:m", "cred:github"];

  test("an off lane's capabilities are not declared and it is listed with limit 0 and none", () => {
    const plan = planLanes(caps, { ...limits, remote_llm: 0 });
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

  test("with deterministic off its capabilities are still declared", () => {
    const plan = planLanes(caps, { ...limits, deterministic: 0 });
    expect(plan.declared).toContain("net");
    expect(plan.lanes[0]).toEqual({ lane: "deterministic", limit: 0, capabilities: [] });
  });
});

describe("laneClaim", () => {
  const plan = planLanes(["net", "tool:httpx", "llm:ollama:m", "cred:github"], limits);
  const none = () => false;

  test("deterministic wants its capabilities with nothing; another lane wants its own with the deterministic ones", () => {
    expect(laneClaim(plan, "deterministic", none)).toEqual({
      want: ["net", "tool:httpx"],
      with: [],
    });
    expect(laneClaim(plan, "local_llm", none)).toEqual({
      want: ["llm:ollama:m"],
      with: ["net", "tool:httpx"],
    });
  });

  test("a hidden capability is left out of want and of with", () => {
    const hidden = (c: Capability) => c === "tool:httpx";
    expect(laneClaim(plan, "deterministic", hidden).want).toEqual(["net"]);
    expect(laneClaim(plan, "metered_api", hidden).with).toEqual(["net"]);
  });

  test("a lane whose capabilities are all hidden wants nothing", () => {
    expect(laneClaim(plan, "metered_api", (c) => c === "cred:github").want).toEqual([]);
  });
});
