import { JOBS, type Signal, type SignalStrength } from "@willy/shared";
import { z } from "zod";
import { politeFetch } from "../../net/http";
import { type FetchCtx, readCapped } from "../../net/web";
import type { ToolCtx } from "../../tools/ctx";
import { stripHtml } from "../html";
import { nameGuesses, stamper } from "./common";

type Job = (typeof JOBS)["enrich_jobs"];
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
    additionalPlain: str,
    lists: z.array(z.looseObject({ text: str, content: str })).nullish(),
  }),
);
const Ashby = z.object({
  jobs: z.array(
    z.looseObject({ title: z.string(), location: str, jobUrl: str, descriptionPlain: str }),
  ),
});
const Workable = z.object({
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

const join = (...parts: (string | null | undefined)[]) => parts.filter(Boolean).join(" ");

const BOARDS: Record<
  Board,
  {
    url: (slug: string, eu: boolean) => string;
    parse: (json: unknown) => Posting[];
    page: (slug: string, eu: boolean) => string;
  }
> = {
  greenhouse: {
    url: (s) => `https://boards-api.greenhouse.io/v1/boards/${s}/jobs?content=true`,
    page: (s) => `https://boards.greenhouse.io/${s}`,
    parse: (json) =>
      Greenhouse.parse(json).jobs.map((j) => ({
        title: j.title,
        location: j.location?.name ?? undefined,
        url: postingUrl(j.absolute_url),
        text: stripHtml(j.content ?? ""),
      })),
  },
  lever: {
    url: (s, eu) => `https://api.${eu ? "eu." : ""}lever.co/v0/postings/${s}?mode=json`,
    page: (s, eu) => `https://jobs.${eu ? "eu." : ""}lever.co/${s}`,
    parse: (json) =>
      Lever.parse(json).map((j) => ({
        title: j.text,
        location: j.categories?.location ?? undefined,
        url: postingUrl(j.hostedUrl),
        text: join(
          j.descriptionPlain,
          ...(j.lists ?? []).map((l) => join(l.text, stripHtml(l.content ?? ""))),
          j.additionalPlain,
        ),
      })),
  },
  ashby: {
    url: (s) => `https://api.ashbyhq.com/posting-api/job-board/${s}`,
    page: (s) => `https://jobs.ashbyhq.com/${s}`,
    parse: (json) =>
      Ashby.parse(json).jobs.map((j) => ({
        title: j.title,
        location: j.location ?? undefined,
        url: postingUrl(j.jobUrl),
        text: j.descriptionPlain ?? "",
      })),
  },
  workable: {
    url: (s) => `https://apply.workable.com/api/v1/widget/accounts/${s}`,
    page: (s) => `https://apply.workable.com/${s}`,
    parse: (json) =>
      Workable.parse(json).jobs.map((j) => ({
        title: j.title,
        location: join(j.city, j.state, j.country) || undefined,
        url: postingUrl(j.url),
        text: stripHtml(j.description ?? ""),
      })),
  },
};

const SLUG = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

const LINK_HOSTS = new Set([
  "boards.greenhouse.io",
  "boards.eu.greenhouse.io",
  "job-boards.greenhouse.io",
  "job-boards.eu.greenhouse.io",
  "jobs.lever.co",
  "jobs.eu.lever.co",
  "jobs.ashbyhq.com",
  "apply.workable.com",
]);

interface SlugCandidate {
  slug: string;
  linked: boolean;
  eu: boolean;
}

/** The board slug a careers link points at, when it is a known board. */
export function slugFromLink(link: string): Omit<SlugCandidate, "linked"> | undefined {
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
  if (!LINK_HOSTS.has(url.hostname) || !candidate || !SLUG.test(candidate)) return undefined;
  return { slug: candidate, eu: url.hostname === "jobs.eu.lever.co" };
}

/** Slugs from careers links first, then guesses from the domain label and the name. */
export function candidateSlugs(payload: z.infer<Job["payload"]>): SlugCandidate[] {
  const fromLinks = payload.careersLinks.flatMap((l) => slugFromLink(l) ?? []);
  const guesses = nameGuesses(payload.domain, payload.name, SLUG);
  const seen = new Set<string>();
  const out: SlugCandidate[] = [];
  const all = [
    ...fromLinks.map((c) => ({ ...c, linked: true })),
    ...guesses.map((slug) => ({ slug, linked: false, eu: false })),
  ];
  for (const c of all) {
    const key = c.slug.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
  }
  return out.slice(0, MAX_SLUGS);
}

async function loadBoard(board: Board, c: SlugCandidate, ctx: JobsCtx): Promise<Posting[]> {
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
      return [];
    }
    const { text, truncated } = await readCapped(res, MAX_BOARD_BYTES);
    if (truncated) {
      ctx.log(`${board} board ${c.slug}: response over ${MAX_BOARD_BYTES} bytes, skipped`);
      return [];
    }
    return BOARDS[board].parse(JSON.parse(text));
  } catch (err) {
    ctx.signal.throwIfAborted();
    ctx.log(`${board} board ${c.slug}: ${err instanceof Error ? err.message : err}, skipped`);
    return [];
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
    const strength: SignalStrength = c.linked ? "strong" : "medium";
    for (const board of Object.keys(BOARDS) as Board[]) {
      if (signals.length >= MAX_JOB_SIGNALS) break;
      for (const post of await loadBoard(board, c, ctx)) {
        if (signals.length >= MAX_JOB_SIGNALS) break;
        signals.push({
          type: "job_post",
          ...stamp(post.url ?? BOARDS[board].page(c.slug, c.eu), strength),
          evidence: `${board} board ${c.slug}, ${
            c.linked ? "linked from the site" : "slug guessed from the name"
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
  return JOBS.enrich_jobs.result.parse({ signals });
}
