import type { Capability, SearchProvider, WebSearchPayload, WebSearchResult } from "@willy/shared";
import type { Cooldowns } from "../cooldowns";
import { QuotaExhausted } from "../quota";

/** The capability a worker offers for `web_search`, whatever searchers it has. */
export const WEB_SEARCH: Capability = "search:web";

export type SearchOutcome = Omit<WebSearchResult, "provider">;

/** One web search provider; `capability` is its own cooldown key. */
export interface Searcher {
  provider: SearchProvider;
  capability: Capability;
  search(req: WebSearchPayload, signal: AbortSignal): Promise<SearchOutcome>;
}

/** Runs the search on the first searcher not cooling that answers; a quota answer cools that searcher and moves on; with none left, refuses quietly as `search:web` until the earliest cooldown ends. */
export async function webSearch(
  req: WebSearchPayload,
  deps: { searchers: Searcher[]; cooldowns: Cooldowns; signal: AbortSignal },
): Promise<WebSearchResult> {
  const { cooldowns } = deps;
  const kept: Date[] = [];
  let last: QuotaExhausted | undefined;
  for (const searcher of deps.searchers) {
    const cooling = cooldowns.until(searcher.capability);
    if (cooling) {
      kept.push(cooling);
      continue;
    }
    try {
      const outcome = await searcher.search(req, deps.signal);
      return { ...outcome, provider: searcher.provider };
    } catch (err) {
      if (!(err instanceof QuotaExhausted)) throw err;
      last = err;
      cooldowns.start(err.capability, err.opts);
      const until = cooldowns.until(err.capability);
      if (until) kept.push(until);
    }
  }
  const earliest = kept.reduce<Date | undefined>((a, b) => (a && a <= b ? a : b), undefined);
  throw new QuotaExhausted(WEB_SEARCH, {
    retryAfter: earliest,
    quiet: true,
    ...(last && { reason: last.message }),
  });
}
