import { afterEach, describe, expect, test } from "bun:test";
import { createCooldowns } from "../src/cooldowns";
import { handlers, stepCapabilities, withSteps } from "../src/handlers";
import { STEPS } from "../src/plugins/step-schemas";
import { QuotaExhausted } from "../src/quota";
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
    expect(stepCapabilities({ deepseek: null, tavily: null })).not.toContain("search:web");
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

    expect(stepCapabilities({ deepseek: null, tavily })).toEqual(["search:web"]);
    expect(server.seen.map((r) => r.path)).toEqual(["/search"]);
    expect(STEPS.web_search.result.parse(result)).toMatchObject({ credits: 1, provider: "tavily" });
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
  describe("with DeepSeek", () => {
    const deepseek = {
      token: "sk-test",
      search: { rpm: null, rpd: null },
      models: { rpm: null, rpd: null },
    };
    const tavily = { token: "tvly-test", rpm: null, rpd: null };
    const deepseekHit = {
      results: [{ url: "https://news.example/d", title: "D", summary: "s", rerank_score: 1 }],
    };

    /** One fake server answering DeepSeek's and Tavily's paths. */
    function bothServer(onDeepseek: () => Response) {
      const server = fakeSearchServer((req) =>
        req.path === "/v1/tools/search" ? onDeepseek() : Response.json(fixture),
      );
      stop = server.stop;
      return server;
    }

    const handlerOf = (
      server: { fetch: typeof fetch },
      config: object,
      cooldowns = createCooldowns(),
    ) => withSteps(handlers, { cooldowns, fetch: server.fetch, ...config }).web_search;

    test("a worker with both keys searches DeepSeek first and names it in the result", async () => {
      const server = bothServer(() => Response.json(deepseekHit));

      const result = await handlerOf(server, { deepseek, tavily })?.(payload, ctx);

      expect(STEPS.web_search.result.parse(result)).toMatchObject({ provider: "deepseek" });
      expect(server.seen.map((r) => r.path)).toEqual(["/v1/tools/search"]);
    });

    test("DeepSeek's 402 runs the same job on Tavily and the next job skips DeepSeek", async () => {
      const server = bothServer(() => new Response("{}", { status: 402 }));
      const handler = handlerOf(server, { deepseek, tavily });

      const first = await handler?.(payload, ctx);
      const second = await handler?.(payload, ctx);

      expect([first, second]).toMatchObject([{ provider: "tavily" }, { provider: "tavily" }]);
      expect(server.seen.filter((r) => r.path === "/v1/tools/search")).toHaveLength(1);
    });

    test("DeepSeek's 429 runs the same job on Tavily", async () => {
      const server = bothServer(() => new Response("{}", { status: 429 }));

      const result = await handlerOf(server, { deepseek, tavily })?.(payload, ctx);

      expect(result).toMatchObject({ provider: "tavily" });
    });

    test("a DeepSeek 500 runs the same job on Tavily and the next job skips DeepSeek", async () => {
      const server = bothServer(() => new Response("{}", { status: 500 }));
      const events: string[] = [];
      const cooldowns = createCooldowns({ onStart: (e) => events.push(e.capability) });
      const handler = handlerOf(server, { deepseek, tavily }, cooldowns);

      const first = await handler?.(payload, ctx);
      const second = await handler?.(payload, ctx);

      expect([first, second]).toMatchObject([{ provider: "tavily" }, { provider: "tavily" }]);
      expect(server.seen.filter((r) => r.path === "/v1/tools/search")).toHaveLength(1);
      expect(events).toEqual([]);
    });

    test("a DeepSeek-only worker fails the job on a 500", async () => {
      const server = bothServer(() => new Response("{}", { status: 500 }));

      await expect(handlerOf(server, { deepseek, tavily: null })?.(payload, ctx)).rejects.toThrow(
        "deepseek search answered 500",
      );
    });

    test("a 402 reaches the Issue and the job error with its message and never the token", async () => {
      const server = bothServer(() =>
        Response.json(
          { error: { message: `Insufficient Balance ${deepseek.token}` } },
          { status: 402 },
        ),
      );
      const events: { reason?: string }[] = [];
      const cooldowns = createCooldowns({ onStart: (e) => events.push(e) });

      const err = (await handlerOf(
        server,
        { deepseek, tavily: null },
        cooldowns,
      )?.(payload, ctx).catch((e: unknown) => e)) as Error;

      expect(events[0]?.reason).toContain("Insufficient Balance");
      expect(events[0]?.reason).not.toContain(deepseek.token);
      expect(err.message).toContain("Insufficient Balance");
      expect(err.message).not.toContain(deepseek.token);
    });

    test("a DeepSeek-only worker refuses the job quietly as search:web on a 402", async () => {
      const server = bothServer(() => new Response("{}", { status: 402 }));
      const events: string[] = [];
      const cooldowns = createCooldowns({ onStart: (e) => events.push(e.capability) });

      const err = await handlerOf(
        server,
        { deepseek, tavily: null },
        cooldowns,
      )?.(payload, ctx).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(QuotaExhausted);
      expect((err as QuotaExhausted).capability).toBe("search:web");
      expect((err as QuotaExhausted).opts.quiet).toBe(true);
      expect(events).toEqual(["search:deepseek"]);
    });

    test("once DeepSeek's rpd is used the job runs on Tavily", async () => {
      const server = bothServer(() => Response.json(deepseekHit));
      const handler = handlerOf(server, {
        deepseek: { ...deepseek, search: { rpm: null, rpd: 1 } },
        tavily,
      });

      const first = await handler?.(payload, ctx);
      const second = await handler?.(payload, ctx);

      expect([first, second]).toMatchObject([{ provider: "deepseek" }, { provider: "tavily" }]);
    });

    test("either key offers search:web and neither offers it", () => {
      expect(stepCapabilities({ deepseek, tavily: null })).toEqual(["search:web"]);
      expect(stepCapabilities({ deepseek: null, tavily })).toEqual(["search:web"]);
      expect(stepCapabilities({ deepseek: null, tavily: null })).toEqual([]);
    });
  });
});
