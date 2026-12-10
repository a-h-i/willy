import type { Signal, SignalStrength } from "@willy/shared";
import { siteOf } from "@willy/shared/site";
import { z } from "zod";
import { politeFetch } from "../../net/http";
import { type FetchCtx, readCapped } from "../../net/web";
import type { ToolCtx } from "../../tools/ctx";
import { stripHtml } from "../html";
import { STEPS } from "../step-schemas";
import { nameGuesses, stamper } from "./common";

type Job = (typeof STEPS)["enrich_jobs"];
export type JobsCtx = ToolCtx & FetchCtx;

type Board = "greenhouse" | "lever" | "ashby" | "workable";

const MAX_SLUGS = 3;
const MAX_JOB_SIGNALS = 200;
const MAX_BOARD_BYTES = 8 * 1024 * 1024;

const KEYWORDS: [string, RegExp][] = [
  ["SOC 2", /\bsoc ?2\b/i],
  ["ISO 27001", /\biso ?27001\b/i],
  ["DevOps", /\bdevops\b/i],
  ["SRE", /\bsre\b/i],
  ["platform", /\bplatform\b/i],
  ["Kubernetes", /\bkubernetes\b/i],
  ["Terraform", /\bterraform\b/i],
  ["AWS", /\baws\b/i],
  ["GCP", /\bgcp\b/i],
  ["Azure", /\bazure\b/i],
  ["security", /\bsecurity\b/i],
  ["compliance", /\bcompliance\b/i],
  ["GDPR", /\bgdpr\b/i],
];

export const keywordsIn = (text: string) =>
  KEYWORDS.filter(([, re]) => re.test(text)).map(([name]) => name);

interface Posting {
  title: string;
  location?: string;
  url?: string;
  text: string;
}

const str = z.string().nullish();
const postingUrl = (url: string | null | undefined) =>
  url && /^https?:\/\//i.test(url) ? url : undefined;

const Greenhouse = z.object({
  jobs: z.array(
    z.looseObject({
      title: z.string(),
      location: z.object({ name: str }).nullish(),
      content: str,
      absolute_url: str,
    }),
  ),
});
const Lever = z.array(
  z.looseObject({
    text: z.string(),
    categories: z.looseObject({ location: str }).nullish(),
    hostedUrl: str,
    descriptionPlain: str,
    description: str,
    additionalPlain: str,
    additional: str,
    lists: z.array(z.looseObject({ text: str, content: str })).nullish(),
  }),
);
const Ashby = z.object({
  jobs: z.array(
    z.looseObject({
      title: z.string(),
      location: str,
      jobUrl: str,
      descriptionPlain: str,
      descriptionHtml: str,
    }),
  ),
});
const Workable = z.object({
  description: str,
  jobs: z.array(
    z.looseObject({
      title: z.string(),
      city: str,
      state: str,
      country: str,
      url: str,
      description: str,
    }),
  ),
});

const HREF = /href\s*=\s*["']([^"']+)["']/gi;
const BARE = /https?:\/\/[^\s"'<>)]+/gi;

/** The http(s) URLs in an HTML string: href values and bare text, with `&amp;` decoded. */
export function linksIn(html: string): string[] {
  const found = [
    ...[...html.matchAll(HREF)].map((m) => m[1] ?? ""),
    ...(html.match(BARE) ?? []).map((u) => u.replace(/[.,;:!?]+$/, "")),
  ];
  return [
    ...new Set(found.map((l) => l.replaceAll("&amp;", "&")).filter((l) => /^https?:\/\//i.test(l))),
  ];
}

interface BoardRead {
  postings: Posting[];
  links: string[];
}

const join = (...parts: (string | null | undefined)[]) => parts.filter(Boolean).join(" ");

const BOARDS: Record<
  Board,
  {
    url: (slug: string, eu: boolean) => string;
    parse: (json: unknown) => BoardRead;
    page: (slug: string, eu: boolean) => string;
  }
> = {
  greenhouse: {
    url: (s) => `https://boards-api.greenhouse.io/v1/boards/${s}/jobs?content=true`,
    page: (s) => `https://boards.greenhouse.io/${s}`,
    parse: (json) => {
      const { jobs } = Greenhouse.parse(json);
      return {
        postings: jobs.map((j) => ({
          title: j.title,
          location: j.location?.name ?? undefined,
          url: postingUrl(j.absolute_url),
          text: stripHtml(j.content ?? ""),
        })),
        links: jobs.flatMap((j) => (j.absolute_url ? [j.absolute_url] : [])),
      };
    },
  },
  lever: {
    url: (s, eu) => `https://api.${eu ? "eu." : ""}lever.co/v0/postings/${s}?mode=json`,
    page: (s, eu) => `https://jobs.${eu ? "eu." : ""}lever.co/${s}`,
    parse: (json) => {
      const list = Lever.parse(json);
      return {
        postings: list.map((j) => ({
          title: j.text,
          location: j.categories?.location ?? undefined,
          url: postingUrl(j.hostedUrl),
          text: join(
            j.descriptionPlain,
            ...(j.lists ?? []).map((l) => join(l.text, stripHtml(l.content ?? ""))),
            j.additionalPlain,
          ),
        })),
        links: list.flatMap((j) =>
          linksIn(join(j.description, ...(j.lists ?? []).map((l) => l.content), j.additional)),
        ),
      };
    },
  },
  ashby: {
    url: (s) => `https://api.ashbyhq.com/posting-api/job-board/${s}`,
    page: (s) => `https://jobs.ashbyhq.com/${s}`,
    parse: (json) => {
      const { jobs } = Ashby.parse(json);
      return {
        postings: jobs.map((j) => ({
          title: j.title,
          location: j.location ?? undefined,
          url: postingUrl(j.jobUrl),
          text: j.descriptionPlain ?? "",
        })),
        links: jobs.flatMap((j) => linksIn(j.descriptionHtml ?? "")),
      };
    },
  },
  workable: {
    url: (s) => `https://apply.workable.com/api/v1/widget/accounts/${s}`,
    page: (s) => `https://apply.workable.com/${s}`,
    parse: (json) => {
      const account = Workable.parse(json);
      return {
        postings: account.jobs.map((j) => ({
          title: j.title,
          location: join(j.city, j.state, j.country) || undefined,
          url: postingUrl(j.url),
          text: stripHtml(j.description ?? ""),
        })),
        links: linksIn(account.description ?? ""),
      };
    },
  },
};

const SLUG = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

const LINK_HOSTS = new Map<string, Board>([
  ["boards.greenhouse.io", "greenhouse"],
  ["boards.eu.greenhouse.io", "greenhouse"],
  ["job-boards.greenhouse.io", "greenhouse"],
  ["job-boards.eu.greenhouse.io", "greenhouse"],
  ["jobs.lever.co", "lever"],
  ["jobs.eu.lever.co", "lever"],
  ["jobs.ashbyhq.com", "ashby"],
  ["apply.workable.com", "workable"],
]);

interface SlugCandidate {
  slug: string;
  linked: boolean;
  eu: boolean;
  boards: Board[];
}

/** The board slug a careers link points at, when it is a known board. */
export function slugFromLink(
  link: string,
): { slug: string; eu: boolean; board: Board } | undefined {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return undefined;
  }
  const first = url.pathname.split("/").filter(Boolean)[0];
  const candidate =
    url.hostname.endsWith("greenhouse.io") && first === "embed"
      ? url.searchParams.get("for")
      : first;
  const board = LINK_HOSTS.get(url.hostname);
  if (!board || !candidate || !SLUG.test(candidate)) return undefined;
  return { slug: candidate, eu: url.hostname === "jobs.eu.lever.co", board };
}

/** Slugs from careers links first, then guesses from the domain label and the name. */
export function candidateSlugs(payload: z.infer<Job["payload"]>): SlugCandidate[] {
  const fromLinks = payload.careersLinks.flatMap((l) => slugFromLink(l) ?? []);
  const guesses = nameGuesses(payload.domain, payload.name, SLUG);
  const seen = new Map<string, SlugCandidate>();
  const out: SlugCandidate[] = [];
  const all = [
    ...fromLinks.map(({ board, ...c }) => ({ ...c, linked: true, boards: [board] })),
    ...guesses.map((slug) => ({ slug, linked: false, eu: false, boards: [] })),
  ];
  for (const c of all) {
    const key = c.slug.toLowerCase();
    const first = seen.get(key);
    if (first) {
      for (const b of c.boards) if (!first.boards.includes(b)) first.boards.push(b);
      continue;
    }
    seen.set(key, c);
    out.push(c);
  }
  return out.slice(0, MAX_SLUGS);
}

/** True when the slug was linked for this board, or the board's own content links the lead's site. */
export function ownBoard(board: Board, c: SlugCandidate, links: string[], domain: string): boolean {
  if (c.boards.includes(board)) return true;
  const site = siteOf(domain);
  return site !== undefined && links.some((l) => siteOf(l) === site);
}

const EMPTY: BoardRead = { postings: [], links: [] };

async function loadBoard(board: Board, c: SlugCandidate, ctx: JobsCtx): Promise<BoardRead> {
  const url = BOARDS[board].url(c.slug, c.eu);
  try {
    const res = await politeFetch(url, {
      signal: ctx.signal,
      fetch: ctx.fetch,
      spacingMs: ctx.spacingMs,
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      if (res.status !== 404) ctx.log(`${board} board ${c.slug}: HTTP ${res.status}, skipped`);
      return EMPTY;
    }
    const { text, truncated } = await readCapped(res, MAX_BOARD_BYTES);
    if (truncated) {
      ctx.log(`${board} board ${c.slug}: response over ${MAX_BOARD_BYTES} bytes, skipped`);
      return EMPTY;
    }
    return BOARDS[board].parse(JSON.parse(text));
  } catch (err) {
    ctx.signal.throwIfAborted();
    ctx.log(`${board} board ${c.slug}: ${err instanceof Error ? err.message : err}, skipped`);
    return EMPTY;
  }
}

/** Reads each candidate slug's public job boards and turns the postings into job_post signals. */
export async function enrichJobs(
  payload: z.infer<Job["payload"]>,
  ctx: JobsCtx,
): Promise<z.infer<Job["result"]>> {
  const stamp = stamper("jobs", new Date().toISOString());
  const signals: Signal[] = [];
  for (const c of candidateSlugs(payload)) {
    for (const board of Object.keys(BOARDS) as Board[]) {
      if (signals.length >= MAX_JOB_SIGNALS) break;
      const { postings, links } = await loadBoard(board, c, ctx);
      if (postings.length === 0) continue;
      if (!ownBoard(board, c, links, payload.domain)) {
        ctx.log(`${board} board ${c.slug}: links no matching site, dropped`);
        continue;
      }
      const linked = c.boards.includes(board);
      const strength: SignalStrength = linked ? "strong" : "medium";
      for (const post of postings) {
        if (signals.length >= MAX_JOB_SIGNALS) break;
        signals.push({
          type: "job_post",
          ...stamp(post.url ?? BOARDS[board].page(c.slug, c.eu), strength),
          evidence: `${board} board ${c.slug}, ${
            linked
              ? "linked from the site"
              : `${c.linked ? "slug linked from the site" : "slug guessed from the name"}, links the company's site`
          }`,
          value: {
            board,
            title: post.title,
            ...(post.location ? { location: post.location } : {}),
            keywords: keywordsIn(`${post.title} ${post.text}`),
          },
        });
      }
    }
  }
  return STEPS.enrich_jobs.result.parse({ signals });
}
