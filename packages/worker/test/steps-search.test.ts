import { describe, expect, test } from "bun:test";
import { JOBS } from "@willy/shared";
import { createCooldowns } from "../src/cooldowns";
import { handlers, stepCapabilities, withSteps } from "../src/handlers";
import fixture from "./fixtures/providers/tavily-search.json";

const ctx = { signal: new AbortController().signal, log: () => {} };

describe("the search_tavily step", () => {
  test("a worker without a Tavily token declares neither search:tavily nor job:search_tavily", () => {
    const steps = withSteps(handlers, { cooldowns: createCooldowns(), tavily: null });

    expect(Object.keys(steps)).not.toContain("search_tavily");
    expect(stepCapabilities(null)).not.toContain("search:tavily");
  });

  test("a worker with a Tavily token declares search:tavily and answers search_tavily", async () => {
    const tavily = { token: "tvly-test", rpm: null, rpd: null };
    let requested = 0;
    const fetch = (async () => {
      requested++;
      return new Response(JSON.stringify(fixture), { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    const steps = withSteps(handlers, { cooldowns: createCooldowns(), tavily, fetch });
    const handler = steps.search_tavily;
    if (!handler) throw new Error("no search_tavily handler");

    const result = await handler(
      { query: '"Loman Brothers" loman.example', maxResults: 5, excludeDomains: ["loman.example"] },
      ctx,
    );

    expect(stepCapabilities(tavily)).toEqual(["search:tavily"]);
    expect(requested).toBe(1);
    expect(JOBS.search_tavily.result.parse(result)).toMatchObject({ credits: 1 });
  });

  test("the rpd limit holds across calls of one worker", async () => {
    const tavily = { token: "tvly-test", rpm: null, rpd: 1 };
    let requested = 0;
    const fetch = (async () => {
      requested++;
      return new Response(JSON.stringify(fixture), { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    const handler = withSteps(handlers, {
      cooldowns: createCooldowns(),
      tavily,
      fetch,
    }).search_tavily;
    const payload = { query: "q", maxResults: 1, excludeDomains: [] };

    await handler?.(payload, ctx);
    await expect(handler?.(payload, ctx)).rejects.toThrow("search:tavily quota exhausted");
    expect(requested).toBe(1);
  });
});
