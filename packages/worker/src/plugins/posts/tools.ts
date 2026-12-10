import { z } from "zod";
import { feedFetch } from "../../steps/feed-fetch";
import { hnSearch } from "../../steps/hn-search";
import { defineTool, quotaOf } from "../define";
import type { FactoryDeps, ToolFactory } from "../deps";
import { finding } from "../enrich/findings";

const MAX_FEEDS = 3;
const MAX_URL = 2000;
const GUESSED_PATHS = ["/feed", "/rss.xml", "/atom.xml", "/blog/feed"];
const REFUSED_SITES = ["linkedin.com", "x.com", "twitter.com"];

const Domain = z.object({ domain: z.string() });
const FeedsInput = Domain.extend({ feeds: z.array(z.string()).max(10).default([]) });

/** True for an http(s) URL willy may fetch: not on linkedin.com, x.com or twitter.com, and not over-long. */
function fetchable(href: string): boolean {
  if (href.length > MAX_URL) return false;
  try {
    const url = new URL(href);
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      !REFUSED_SITES.some((site) => host === site || host.endsWith(`.${site}`))
    );
  } catch {
    return false;
  }
}

/** The first 3 of the site's feed links willy may fetch, else the four guessed paths on the domain. */
function feedUrls(feeds: readonly string[], domain: string): string[] {
  const found = feeds.filter(fetchable).slice(0, MAX_FEEDS);
  return found.length > 0 ? found : GUESSED_PATHS.map((path) => `https://${domain}${path}`);
}

const seenAtOf = (deps: FactoryDeps) => (deps.now?.() ?? new Date()).toISOString();

const feedsTool: ToolFactory = (deps) =>
  defineTool({
    name: "posts.feeds",
    description: "Reads a company's blog and news feeds for its recent posts.",
    schema: FeedsInput,
    lane: "deterministic",
    run: async (input, ctx) => {
      const domain = input.domain.toLowerCase();
      const { items } = await feedFetch(
        { urls: feedUrls(input.feeds, domain), maxFeeds: 3, maxItems: 10, domain },
        {
          signal: ctx.signal,
          log: ctx.log,
          fetch: deps.fetch,
          spacingMs: deps.spacingMs,
          robots: deps.robots,
        },
      );
      const url = items[0]?.url ?? `https://${domain}`;
      return { findings: [finding("posts.feed", { items }, { url }, seenAtOf(deps))] };
    },
  });

const hnTool: ToolFactory = (deps) =>
  defineTool({
    name: "posts.hn",
    description: "Finds the Hacker News stories that link to a company's website.",
    schema: Domain,
    lane: "deterministic",
    run: (input, ctx) =>
      quotaOf("posts.hn", async () => {
        const { stories } = await hnSearch(input.domain, {
          signal: ctx.signal,
          cooldowns: deps.cooldowns,
          fetch: deps.fetch,
          spacingMs: deps.spacingMs,
        });
        const url = stories[0]?.url ?? `https://${input.domain.trim().toLowerCase()}`;
        return {
          findings: [finding("posts.hn", { items: stories }, { url }, seenAtOf(deps))],
        };
      }),
  });

export const postsToolFactories: ToolFactory[] = [feedsTool, hnTool];
