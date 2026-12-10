import { RetryLater } from "@willy/harness";
import type { PostItem } from "@willy/shared";
import { robotsAllows, robotsRetryAt } from "../net/robots";
import { type FetchCtx, fetchFollowing } from "../net/web";
import { neverFetched } from "../plugins/enrich/sitemap";
import { parseFeed } from "../plugins/feed";
import type { FeedFetchPayload, FeedFetchResult } from "../plugins/step-schemas";

const MAX_FEED_BYTES = 1024 * 1024;

const time = (item: PostItem) =>
  item.publishedAt ? Date.parse(item.publishedAt) : Number.NEGATIVE_INFINITY;

/** Newest first; undated items after dated ones, in feed order. */
const newestFirst = (a: PostItem, b: PostItem) =>
  time(a) === time(b) ? 0 : time(b) > time(a) ? 1 : -1;

/** Fetches the feed URLs in order through robots and the polite fetch until `maxFeeds` have yielded items, keeping the `maxItems` newest of each; a URL that fails or answers non-2xx is skipped, and the step throws when every URL failed (no answer, 5xx, 429 or unreadable robots.txt) and none answered, asking for the retry no sooner than robots.txt is read again. */
export async function feedFetch(
  payload: FeedFetchPayload,
  run: FetchCtx,
): Promise<FeedFetchResult> {
  const ctx: FetchCtx = { ...run, leadSite: payload.domain };
  const items: PostItem[] = [];
  let feeds = 0;
  let answered = false;
  let failed = false;
  let retryAt: Date | undefined;
  const allowed = async (url: string) => {
    if (neverFetched(url)) return false;
    const { pathname, search } = new URL(url);
    if (await robotsAllows(url, pathname + search, ctx)) return true;
    const retry = await robotsRetryAt(url, ctx);
    if (retry) {
      failed = true;
      if (!retryAt || retry > retryAt) retryAt = retry;
    }
    return false;
  };
  for (const url of payload.urls) {
    if (feeds >= payload.maxFeeds) break;
    try {
      const res = await fetchFollowing(url, ctx, { beforeHop: allowed, maxBytes: MAX_FEED_BYTES });
      if (res && (res.status >= 500 || res.status === 429)) failed = true;
      else if (res) answered = true;
      if (!res?.ok) {
        ctx.log(`feed ${url}: ${res ? `status ${res.status}` : "not fetched"}`);
        continue;
      }
      const found = parseFeed(res.text, res.url).sort(newestFirst).slice(0, payload.maxItems);
      if (found.length === 0) continue;
      feeds += 1;
      items.push(...found);
    } catch (err) {
      ctx.signal.throwIfAborted();
      failed = true;
      ctx.log(`feed ${url}: ${err instanceof Error ? err.message : err}`);
    }
  }
  if (failed && !answered) {
    throw new RetryLater("every feed failed: no answer, a 5xx or a 429", retryAt);
  }
  return { items };
}
