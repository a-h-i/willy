import type { RobotsCache } from "../net/robots";
import { enrichDns } from "../plugins/enrich/dns";
import { enrichGithub } from "../plugins/enrich/github";
import { enrichHttp } from "../plugins/enrich/http";
import { enrichJobs } from "../plugins/enrich/jobs";
import { enrichPages } from "../plugins/enrich/pages";
import { enrichStatus } from "../plugins/enrich/status";
import { enrichSubdomains } from "../plugins/enrich/subdomains";
import { feedFetch } from "../steps/feed-fetch";
import { ping } from "./ping";

// biome-ignore lint/suspicious/noExplicitAny: handlers are stored by job type with differing payloads
export type Handler<P = any, R = unknown> = (
  payload: P,
  ctx: { signal: AbortSignal; log: (msg: string) => void; robots?: RobotsCache },
) => Promise<R>;

export type Handlers = Record<string, Handler>;

export const handlers: Handlers = {
  ping,
  enrich_dns: enrichDns,
  enrich_http: enrichHttp,
  enrich_subdomains: enrichSubdomains,
  enrich_pages: enrichPages,
  enrich_jobs: enrichJobs,
  enrich_github: enrichGithub,
  enrich_status: enrichStatus,
  feed_fetch: feedFetch,
};
