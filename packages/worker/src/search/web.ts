import type { Cooldowns } from "@willy/harness";
import { QuotaExhausted } from "@willy/harness";
import type { Capability } from "@willy/shared";
import type { SearchProvider, WebSearchPayload, WebSearchResult } from "../plugins/step-schemas";

/** The capability a worker offers for `web_search`, whatever searchers it has. */
export const WEB_SEARCH: Capability = "search:web";

export type SearchOutcome = Omit<WebSearchResult, "provider">;

/** A searcher's outage (timeout, network error, 408 or 5xx); the chain moves on while a later searcher exists. */
export class SearchFault extends Error {
  constructor(message: string, opts?: ErrorOptions) {
    super(message, opts);
    this.name = "SearchFault";
  }
}

export const FAULT_COOLDOWN_MS = 60_000;

/** One web search provider; `capability` is its own cooldown key. */
export interface Searcher {
  provider: SearchProvider;
  capability: Capability;
  search(req: WebSearchPayload, signal: AbortSignal): Promise<SearchOutcome>;
}

/** Runs the search on the first searcher not cooling that answers; a quota answer or an outage cools that searcher (an outage for 60 s, quietly) and moves on, an outage of the last searcher failing the job; with none left, refuses quietly as `search:web` until the earliest cooldown ends. */
export async function webSearch(
  req: WebSearchPayload,
  deps: { searchers: Searcher[]; cooldowns: Cooldowns; signal: AbortSignal },
): Promise<WebSearchResult> {
  const { cooldowns } = deps;
  const kept: Date[] = [];
  let last: QuotaExhausted | undefined;
  for (const [i, searcher] of deps.searchers.entries()) {
    const cooling = cooldowns.until(searcher.capability);
    if (cooling) {
      kept.push(cooling);
      continue;
    }
    try {
      const outcome = await searcher.search(req, deps.signal);
      return { ...outcome, provider: searcher.provider };
    } catch (err) {
      if (err instanceof SearchFault && i < deps.searchers.length - 1) {
        cooldowns.start(searcher.capability, {
          forMs: FAULT_COOLDOWN_MS,
          quiet: true,
        });
        continue;
      }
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
