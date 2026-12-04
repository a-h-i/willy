import { afterEach, describe, expect, test } from "bun:test";
import { JOBS } from "@willy/shared";
import { createCooldowns } from "../src/cooldowns";
import { handlers, stepCapabilities, withSteps } from "../src/handlers";
import { fakeSearchServer } from "./fake-search";
import fixture from "./fixtures/providers/tavily-search.json";

const ctx = { signal: new AbortController().signal, log: () => {} };
const payload = {
  query: '"Loman Brothers" loman.example',
  maxResults: 5,
  excludeDomains: ["loman.example"],
};

let stop = () => {};
afterEach(() => stop());

/** A fake Tavily answering every search with `answer`. */
function tavilyServer(answer: () => Response) {
  const server = fakeSearchServer(answer);
  stop = server.stop;
  return server;
}

describe("the web_search step", () => {
  test("a worker without a search key declares neither search:web nor job:web_search", () => {
    const steps = withSteps(handlers, { cooldowns: createCooldowns(), tavily: null });

    expect(Object.keys(steps)).not.toContain("web_search");
    expect(stepCapabilities({ tavily: null, gemini: null })).not.toContain("search:web");
  });

  test("a worker with a Tavily token declares search:web and answers web_search with provider tavily", async () => {
    const tavily = { token: "tvly-test", rpm: null, rpd: null };
    const server = tavilyServer(() => Response.json(fixture));
    const steps = withSteps(handlers, {
      cooldowns: createCooldowns(),
      tavily,
      fetch: server.fetch,
    });
    const handler = steps.web_search;
    if (!handler) throw new Error("no web_search handler");

    const result = await handler(payload, ctx);

    expect(stepCapabilities({ tavily, gemini: null })).toEqual(["search:web"]);
    expect(server.seen.map((r) => r.path)).toEqual(["/search"]);
    expect(JOBS.web_search.result.parse(result)).toMatchObject({ credits: 1, provider: "tavily" });
  });

  test("a Tavily quota answer refuses the job as search:web quota exhausted", async () => {
    const tavily = { token: "tvly-test", rpm: null, rpd: null };
    const server = tavilyServer(() => new Response("{}", { status: 432 }));
    const handler = withSteps(handlers, {
      cooldowns: createCooldowns(),
      tavily,
      fetch: server.fetch,
    }).web_search;

    await expect(handler?.(payload, ctx)).rejects.toThrow("search:web quota exhausted");
  });

  test("the rpd limit holds across calls of one worker", async () => {
    const tavily = { token: "tvly-test", rpm: null, rpd: 1 };
    const server = tavilyServer(() => Response.json(fixture));
    const handler = withSteps(handlers, {
      cooldowns: createCooldowns(),
      tavily,
      fetch: server.fetch,
    }).web_search;
    const one = { query: "q", maxResults: 1, excludeDomains: [] };

    await handler?.(one, ctx);
    await expect(handler?.(one, ctx)).rejects.toThrow("search:web quota exhausted");
    expect(server.seen).toHaveLength(1);
  });
});
