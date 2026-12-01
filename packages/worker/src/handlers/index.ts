import type { JobType, ResolvedLlmTask } from "@willy/shared";
import { enrichDns } from "../plugins/enrich/dns";
import { enrichGithub } from "../plugins/enrich/github";
import { enrichHttp } from "../plugins/enrich/http";
import { enrichJobs } from "../plugins/enrich/jobs";
import { enrichPages } from "../plugins/enrich/pages";
import { enrichSubdomains } from "../plugins/enrich/subdomains";
import { ping } from "./ping";
import { sourceRun } from "./source-run";

// biome-ignore lint/suspicious/noExplicitAny: handlers are stored by job type with differing payloads
export type Handler<P = any, R = unknown> = (
  payload: P,
  ctx: { signal: AbortSignal; log: (msg: string) => void; llm?: ResolvedLlmTask },
) => Promise<R>;

export type Handlers = Partial<Record<JobType, Handler>>;

export const handlers: Handlers = {
  ping,
  source_run: sourceRun,
  enrich_dns: enrichDns,
  enrich_http: enrichHttp,
  enrich_subdomains: enrichSubdomains,
  enrich_pages: enrichPages,
  enrich_jobs: enrichJobs,
  enrich_github: enrichGithub,
};
