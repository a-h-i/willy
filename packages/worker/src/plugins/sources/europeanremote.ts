import { robotsAllows } from "../../net/robots";
import { readCapped } from "../../net/web";
import { decodeEntities } from "../html";
import { domainOf, fetchOk, normaliseUrl, type SourceCtx } from "./common";

const TEAM_URL = /^https?:\/\/(?:www\.)?europeanremote\.com\/teams\/([^/?#]+)\/?(?:[?#].*)?$/i;
const MAX_PAGE_BYTES = 1024 * 1024;
const PAGE_TIMEOUT_MS = 15_000;
const ANCHOR = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
const HREF = /(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;

const ownSite = (url: string) => {
  const domain = domainOf(url);
  return domain === "europeanremote.com" || !!domain?.endsWith(".europeanremote.com");
};

/** The href of the first anchor whose visible text is "Website", or null. */
export function websiteLink(html: string): string | null {
  for (const [, attrs = "", inner = ""] of html.matchAll(ANCHOR)) {
    const text = decodeEntities(inner.replace(/<[^>]*>/g, ""))
      .replace(/\s+/g, " ")
      .trim();
    if (text.toLowerCase() !== "website") continue;
    const m = HREF.exec(attrs);
    const href = m?.[1] ?? m?.[2] ?? m?.[3];
    if (href) return decodeEntities(href);
  }
  return null;
}

/** A EuropeanRemote team URL becomes the company website from its page; other URLs pass through, failures give null. */
export async function resolveEuropeanRemote(url: string, ctx: SourceCtx): Promise<string | null> {
  const slug = TEAM_URL.exec(url)?.[1];
  if (!slug) return ownSite(url) ? null : url;
  const path = `/teams/${slug}/`;
  const pageUrl = `https://europeanremote.com${path}`;
  try {
    if (!(await robotsAllows(pageUrl, path, ctx))) {
      ctx.log(`robots.txt disallows ${pageUrl}`);
      return null;
    }
    const res = await fetchOk(pageUrl, ctx, { timeoutMs: PAGE_TIMEOUT_MS });
    const { text } = await readCapped(res, MAX_PAGE_BYTES);
    const site = normaliseUrl(websiteLink(text) ?? "");
    if (!site || ownSite(site)) {
      ctx.log(`no company website on ${pageUrl}`);
      return null;
    }
    return site;
  } catch (err) {
    if (ctx.signal.aborted) throw err;
    ctx.log(`could not resolve ${pageUrl}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}
