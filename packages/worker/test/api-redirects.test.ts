import { afterEach, describe, expect, test } from "bun:test";
import { createCooldowns, createLimiter, nextLocalMidnight } from "@willy/harness";
import { RobotsClient } from "../src/net/robots-client";
import { createDeepSeekSearchLimiter, deepseekSearch } from "../src/search/deepseek";
import { tavilySearch } from "../src/search/tavily";
import { fakeSearchServer } from "./fake-search";
import tavily from "./fixtures/providers/tavily-search.json";

const signal = new AbortController().signal;
const NOW = new Date("2026-12-04T10:00:00Z");
const search = { query: "Loman Brothers", maxResults: 5, excludeDomains: ["loman.example"] };

const servers: ReturnType<typeof fakeSearchServer>[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.stop();
});

/** A local API that redirects every path to `/moved<path>`, where it answers `landing`. */
function movedApi(landing: () => Response) {
  const server = fakeSearchServer((req) =>
    req.path.startsWith("/moved")
      ? landing()
      : new Response(null, { status: 301, headers: { location: `/moved${req.path}` } }),
  );
  servers.push(server);
  const followed = () => server.seen.some((r) => r.path.startsWith("/moved"));
  return { fetch: server.fetch, followed };
}

const rejects = (p: Promise<unknown>) =>
  p.then(
    () => false,
    () => true,
  );

describe("fixed APIs refuse redirects", () => {
  test("tavily", async () => {
    const api = movedApi(() => Response.json(tavily));
    const limiter = createLimiter({
      capability: "search:tavily",
      rpm: null,
      rpd: null,
      resetAt: nextLocalMidnight,
    });
    const deps = {
      token: "tvly-test",
      fetch: api.fetch,
      signal,
      limiter,
      cooldowns: createCooldowns(),
    };
    expect(await rejects(tavilySearch(search, deps))).toBe(true);
    expect(api.followed()).toBe(false);
  });

  test("deepseek", async () => {
    const api = movedApi(() => Response.json({ results: [] }));
    const deps = {
      token: "sk-test",
      fetch: api.fetch,
      signal,
      limiter: createDeepSeekSearchLimiter({ rpm: null, rpd: null }),
      cooldowns: createCooldowns(),
      now: () => NOW,
    };
    expect(await rejects(deepseekSearch(search, deps))).toBe(true);
    expect(api.followed()).toBe(false);
  });

  test("the robots client", async () => {
    const api = movedApi(() => Response.json({ robots: null }));
    const client = new RobotsClient("http://willy.example", "wly_t", api.fetch);
    expect(await rejects(client.lookupRobots("https://loman.example"))).toBe(true);
    expect(api.followed()).toBe(false);
  });
});
