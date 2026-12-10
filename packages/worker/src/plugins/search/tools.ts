import { MAX_SEARCH_QUERY } from "@willy/shared";
import type { Finding } from "@willy/shared/engine";
import { z } from "zod";
import { createDeepSeekSearchLimiter, deepseekSearcher } from "../../search/deepseek";
import { createTavilyLimiter, tavilySearcher } from "../../search/tavily";
import { type Searcher, webSearch } from "../../search/web";
import { defineTool, quotaOf } from "../define";
import type { FactoryDeps, ToolFactory } from "../deps";
import { finding, isCitable } from "../enrich/findings";

const MAX_TEXT = 3000;

const SearchInput = z.object({
  query: z.string().min(1).max(MAX_SEARCH_QUERY),
  maxResults: z.number().int().min(1).max(10),
  excludeDomains: z.array(z.string()).max(150).default([]),
  timeRange: z.literal("year").optional(),
});

/** The searchers the config holds keys for, DeepSeek first. */
function searchersOf(deps: FactoryDeps): Searcher[] {
  const { deepseek, tavily } = deps.config;
  const common = { fetch: deps.fetch ?? fetch, cooldowns: deps.cooldowns };
  return [
    ...(deepseek
      ? [
          deepseekSearcher({
            ...common,
            token: deepseek.token,
            limiter: createDeepSeekSearchLimiter(deepseek.search),
          }),
        ]
      : []),
    ...(tavily
      ? [tavilySearcher({ ...common, token: tavily.token, limiter: createTavilyLimiter(tavily) })]
      : []),
  ];
}

const webSearchTool: ToolFactory = (deps) => {
  const searchers = searchersOf(deps);
  if (searchers.length === 0) {
    return { name: "web.search", needs: "WILLY_TAVILY_API_TOKEN or WILLY_DEEPSEEK_API_TOKEN" };
  }
  return defineTool({
    name: "web.search",
    description: "Searches the web and returns the results with their page text.",
    schema: SearchInput,
    lane: "metered_api",
    run: (input, ctx) =>
      quotaOf("web.search", async () => {
        const out = await webSearch(input, {
          searchers,
          cooldowns: deps.cooldowns,
          signal: ctx.signal,
        });
        const items = out.results
          .filter((result) => isCitable(result.url))
          .map(({ url, title, snippet, text, publishedAt }) => ({
            url,
            title,
            snippet,
            text: text === null ? null : text.slice(0, MAX_TEXT),
            ...(publishedAt ? { publishedAt } : {}),
          }));
        const url = items[0]?.url;
        const findings: Finding[] = [];
        if (url) {
          const seenAt = (deps.now?.() ?? new Date()).toISOString();
          findings.push(
            finding(
              "search.results",
              { query: input.query, provider: out.provider, items },
              { url },
              seenAt,
            ),
          );
        }
        return { findings };
      }),
  });
};

export const searchToolFactories: ToolFactory[] = [webSearchTool];
