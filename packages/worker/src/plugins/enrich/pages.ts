import { type PageKind, type Signal, type SiteMeta, truncate } from "@willy/shared";
import { isNonCompanySite } from "@willy/shared/site";
import type { z } from "zod";
import { robotsAllows } from "../../net/robots";
import { type FetchCtx, fetchFollowing, sameSite } from "../../net/web";
import type { ToolCtx } from "../../tools/ctx";
import { ToolError } from "../../tools/spawn";
import { trafilatura } from "../../tools/trafilatura";
import { decodeEntities, extractFeedLinks, extractLinks, type Link } from "../html";
import { orgDataOf, orgNameOf } from "../jsonld";
import { STEPS } from "../step-schemas";
import { stamper } from "./common";
import { securityTxtOf } from "./security-txt";
import { neverFetched, normalizeUrl, sitemapCandidates } from "./sitemap";

type Job = (typeof STEPS)["enrich_pages"];
export type PagesCtx = ToolCtx & FetchCtx;

const MAX_PAGES = 10;
const MAX_SITEMAP_PAGES = 10;
const MAX_SITEMAP_ATTEMPTS = 20;
const MAX_ORG_DATA = 10;
const MAX_FEEDS = 10;
const MAX_URL = 2000;
const TEXT_PLAIN = /^text\/plain\b/i;
const HTML = /^(text\/html|application\/xhtml\+xml)\b/i;
const MAX_TEXT = 50_000;
const MAX_LINK_TEXT = 40;
const MAX_META = 300;
const MAX_SITE_NAME = 200;
const MAX_META_KEYWORDS = 10;
const MAX_META_KEYWORD = 80;

type LinkedKind = Exclude<PageKind, "home">;

/** Kinds in match priority; each matches a whole path segment or whole words of the link text. */
const KIND_WORDS: [LinkedKind, string[]][] = [
  ["subprocessors", ["subprocessors", "sub-processors"]],
  ["trust", ["trust", "trust-center"]],
  ["security", ["security"]],
  ["privacy", ["privacy"]],
  ["careers", ["careers", "jobs", "join-us", "work-with-us"]],
  ["about", ["about", "company"]],
  ["team", ["team", "people", "leadership"]],
  ["status", ["status"]],
];

const ATS_HOSTS = new Set([
  "boards.greenhouse.io",
  "job-boards.greenhouse.io",
  "jobs.lever.co",
  "jobs.ashbyhq.com",
  "apply.workable.com",
]);

const GITHUB_RESERVED = new Set([
  "features",
  "pricing",
  "about",
  "login",
  "sponsors",
  "topics",
  "marketplace",
  "orgs",
]);

const slug = (s: string) => s.toLowerCase().replace(/[\s_]+/g, "-");

function kindOf(link: Link): LinkedKind | undefined {
  const url = new URL(link.url);
  if (url.pathname.toLowerCase().includes(".well-known/")) return undefined;
  const segments = url.pathname.toLowerCase().split("/").filter(Boolean).reverse();
  const matches = (kind: LinkedKind, names: string[], text: string) =>
    names.some((n) => new RegExp(`(^|[^a-z0-9-])${n}($|[^a-z0-9-])`).test(text)) && kind;
  for (const segment of segments) {
    const hit = KIND_WORDS.find(([, names]) => names.includes(segment));
    if (hit) return hit[0];
  }
  const words = link.text.length <= MAX_LINK_TEXT ? slug(link.text) : "";
  for (const [kind, names] of KIND_WORDS) if (matches(kind, names, words)) return kind;
  return undefined;
}

/** One page per kind, the first link on the home page that matches it. */
export function classifyLinks(home: string, links: Link[]): { url: string; kind: LinkedKind }[] {
  const found = new Map<LinkedKind, string>();
  for (const link of links) {
    if (!sameSite(home, link.url) || link.url === home) continue;
    const kind = kindOf(link);
    if (kind && !found.has(kind)) found.set(kind, link.url);
  }
  return [...found].map(([kind, url]) => ({ url, kind }));
}

const githubOrg = (url: URL): string | undefined => {
  if (url.hostname !== "github.com" && url.hostname !== "www.github.com") return undefined;
  const [first, second] = url.pathname.split("/").filter(Boolean);
  const org = first === "orgs" ? second : first;
  return org && (first === "orgs" || !GITHUB_RESERVED.has(first ?? "")) ? org : undefined;
};

const STATUS_HOST_SUFFIXES = [".statuspage.io", ".betteruptime.com"];
const MAX_STATUS_LINKS = 5;

/** A link on any site whose path or text names a status page, or that is hosted by Statuspage or Better Stack. */
function isStatusLink(link: Link): boolean {
  if (neverFetched(link.url)) return false;
  const host = new URL(link.url).hostname.toLowerCase();
  return STATUS_HOST_SUFFIXES.some((s) => host.endsWith(s)) || kindOf(link) === "status";
}

const unique = (values: string[]) => [...new Set(values)];

const metaText = (raw: string, max: number) => {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  return collapsed ? truncate(collapsed, max).trimEnd() : undefined;
};

/** A page's first `<meta property="og:site_name">`, `<meta name="description">`, `<meta property="og:description">` and `<meta name="keywords">` contents. */
export function siteMetaOf(html: string): SiteMeta {
  const found = new Map<string, string>();
  for (const m of html.matchAll(/<meta\s[^>]*>/gi)) {
    const tag = m[0];
    const attr = (name: string) => {
      const a = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(
        tag,
      );
      return a ? decodeEntities(a[1] ?? a[2] ?? a[3] ?? "") : undefined;
    };
    const name = (attr("name") ?? attr("property"))?.trim().toLowerCase();
    const content = attr("content");
    if (name && content !== undefined && !found.has(name)) found.set(name, content);
  }
  const meta: SiteMeta = { keywords: [] };
  const siteName = metaText(found.get("og:site_name") ?? "", MAX_SITE_NAME);
  if (siteName) meta.siteName = siteName;
  const description = metaText(found.get("description") ?? "", MAX_META);
  const ogDescription = metaText(found.get("og:description") ?? "", MAX_META);
  if (description) meta.description = description;
  if (ogDescription) meta.ogDescription = ogDescription;
  meta.keywords = (found.get("keywords") ?? "")
    .split(",")
    .flatMap((k) => metaText(k, MAX_META_KEYWORD) ?? [])
    .slice(0, MAX_META_KEYWORDS);
  return meta;
}

/** Fetches a company's key pages politely and returns their text, page signals, careers and GitHub links, feed links and the organizations their JSON-LD describes. */
export async function enrichPages(
  payload: z.infer<Job["payload"]>,
  run: PagesCtx,
): Promise<z.infer<Job["result"]>> {
  const ctx: PagesCtx = { ...run, leadSite: payload.domain };
  const stamp = stamper("pages", new Date().toISOString());
  const signals: Signal[] = [];
  const pages: z.infer<Job["result"]>["pages"] = [];
  const allLinks: Link[] = [];
  const careersPages: string[] = [];
  const orgData: z.infer<Job["result"]>["orgData"] = [];
  const feeds: string[] = [];
  let siteMeta: SiteMeta = { keywords: [] };

  const guard = async (url: string) => {
    if (neverFetched(url)) return false;
    const { pathname, search } = new URL(url);
    const allowed = await robotsAllows(url, pathname + search, ctx);
    if (!allowed) {
      signals.push({
        type: "robots_disallowed",
        ...stamp(url, "strong"),
        value: { path: pathname },
      });
    }
    return allowed;
  };

  const attempted = new Set<string>();

  const fetchPage = async (url: string, kind: PageKind): Promise<Link[]> => {
    attempted.add(normalizeUrl(url));
    let res: Awaited<ReturnType<typeof fetchFollowing>>;
    try {
      const beforeHop =
        kind === "sitemap"
          ? async (hop: string) => (hop === url || !attempted.has(normalizeUrl(hop))) && guard(hop)
          : guard;
      res = await fetchFollowing(url, ctx, { beforeHop, accept: HTML });
    } catch (err) {
      ctx.signal.throwIfAborted();
      ctx.log(`skipping ${url}: ${err instanceof Error ? err.message : err}`);
      return [];
    }
    if (!res?.ok) return [];
    if (!HTML.test(res.contentType)) return [];
    if (!sameSite(res.url, payload.domain) && isNonCompanySite(res.url)) return [];
    attempted.add(normalizeUrl(res.url));
    const links = extractLinks(res.text, res.url);
    orgData.push(...orgDataOf(res.text, res.url));
    if (kind === "home") {
      siteMeta = siteMetaOf(res.text);
      const orgName = orgNameOf(res.text, res.url);
      if (orgName) siteMeta.orgName = orgName;
    }
    feeds.push(...extractFeedLinks(res.text, res.url));
    try {
      const { title, text } = await trafilatura(res.text, ctx);
      pages.push({ url: res.url, kind, text: text.slice(0, MAX_TEXT) });
      signals.push({
        type: "page",
        ...stamp(res.url, "strong"),
        value: { kind, ...(title ? { title: title.slice(0, 300) } : {}) },
      });
    } catch (err) {
      ctx.signal.throwIfAborted();
      if (!(err instanceof ToolError || err instanceof SyntaxError)) throw err;
      ctx.log(`text extraction failed for ${res.url}: ${err.message}`);
    }
    if (kind === "careers") careersPages.push(res.url);
    allLinks.push(...links);
    return links;
  };

  const readSecurityTxt = async (home: string) => {
    const url = new URL("/.well-known/security.txt", home).href;
    let res: Awaited<ReturnType<typeof fetchFollowing>>;
    try {
      res = await fetchFollowing(url, ctx, {
        beforeHop: guard,
        accept: TEXT_PLAIN,
        maxBytes: 32_768,
        crossSite: true,
      });
    } catch (err) {
      ctx.signal.throwIfAborted();
      ctx.log(`security.txt ${url}: ${err instanceof Error ? err.message : err}`);
      return;
    }
    if (!res || !(res.ok || res.status === 404 || res.status === 410)) return;
    const found = res.ok && TEXT_PLAIN.test(res.contentType);
    const parsed = found
      ? securityTxtOf(res.text, new Date())
      : { present: false, contact: false, expired: false };
    signals.push({
      type: "security_txt",
      ...stamp(res.url, "strong"),
      value: { host: new URL(res.url).hostname, ...parsed },
    });
  };

  const homeLinks = await fetchPage(payload.baseUrl, "home");
  const homePage = pages[0]?.url ?? payload.baseUrl;
  for (const { url, kind } of classifyLinks(homePage, homeLinks).slice(0, MAX_PAGES - 1)) {
    await fetchPage(url, kind);
  }

  await readSecurityTxt(homePage);

  const sitemapStored = () => pages.filter((p) => p.kind === "sitemap").length;
  let attempts = 0;
  for (const url of await sitemapCandidates(homePage, attempted, ctx)) {
    if (sitemapStored() >= MAX_SITEMAP_PAGES || attempts >= MAX_SITEMAP_ATTEMPTS) break;
    if (attempted.has(normalizeUrl(url))) continue;
    attempts++;
    await fetchPage(url, "sitemap");
  }

  const careers = [...careersPages];
  const github: string[] = [];
  for (const link of allLinks) {
    const url = new URL(link.url);
    if (ATS_HOSTS.has(url.hostname)) careers.push(link.url);
    const org = githubOrg(url);
    if (org) github.push(`https://github.com/${org}`);
  }
  return STEPS.enrich_pages.result.parse({
    signals: signals.slice(0, 500),
    pages,
    links: {
      careers: unique(careers),
      github: unique(github),
      status: unique(allLinks.filter(isStatusLink).map((l) => l.url)).slice(0, MAX_STATUS_LINKS),
    },
    orgData: orgData.slice(0, MAX_ORG_DATA),
    feeds: unique(feeds)
      .filter((url) => url.length <= MAX_URL && !neverFetched(url))
      .slice(0, MAX_FEEDS),
    siteMeta,
  });
}
