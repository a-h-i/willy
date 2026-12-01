import { JOBS, type Signal } from "@willy/shared";
import type { z } from "zod";
import type { ToolCtx } from "../../tools/ctx";
import { httpx } from "../../tools/httpx";
import { subfinder } from "../../tools/subfinder";
import { hostingFromResponse, stamper } from "./common";

type Job = (typeof JOBS)["enrich_subdomains"];
type Kind = Extract<Signal, { type: "subdomain" }>["value"]["kind"];

const HOST_PATTERN = /^[a-z0-9_-]+(\.[a-z0-9_-]+)*$/;
const MAX_HOSTS = 20;
const RATE_LIMIT = 2;

const KINDS: Record<string, Kind> = {
  status: "status",
  trust: "trust",
  security: "trust",
  compliance: "trust",
  docs: "docs",
  developer: "docs",
  developers: "docs",
  "api-docs": "docs",
  help: "docs",
  support: "docs",
  app: "app",
  dashboard: "app",
  console: "app",
  portal: "app",
  my: "app",
};

export const subdomainKind = (host: string): Kind => KINDS[host.split(".")[0] ?? ""] ?? "other";

/** Hosts under the domain, excluding the apex, www and wildcards; known kinds first, then shortest. */
export function pickHosts(domain: string, found: string[]): string[] {
  const hosts = found
    .map((h) => h.trim().toLowerCase())
    .filter((h) => HOST_PATTERN.test(h) && h.endsWith(`.${domain}`) && h !== `www.${domain}`);
  const rank = (h: string) => (subdomainKind(h) === "other" ? 1 : 0);
  return hosts
    .sort((a, b) => rank(a) - rank(b) || a.length - b.length || a.localeCompare(b))
    .slice(0, MAX_HOSTS);
}

const hostOf = (url: string): string | null => {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
};

/** Finds subdomains passively, probes a capped set of them and reports each one's kind and hosting. */
export async function enrichSubdomains(
  payload: z.infer<Job["payload"]>,
  ctx: ToolCtx,
): Promise<z.infer<Job["result"]>> {
  const stamp = stamper("subdomains", new Date().toISOString());
  const domain = payload.domain.toLowerCase();
  const hosts = pickHosts(domain, await subfinder(domain, ctx));
  const probed = await httpx(hosts, ctx, { techDetect: false, rateLimit: RATE_LIMIT });
  const hostingOf = new Map<string, string>();
  for (const r of probed) {
    const host = hostOf(r.url);
    if (!host) continue;
    const provider = hostingFromResponse(r)[0]?.provider;
    if (provider && !hostingOf.has(host)) hostingOf.set(host, provider);
  }
  const signals: Signal[] = hosts.map((host) => {
    const kind = subdomainKind(host);
    const hosting = hostingOf.get(host);
    return {
      type: "subdomain",
      ...stamp(`https://${host}`, kind === "other" ? "weak" : "medium"),
      value: { host, kind, ...(hosting ? { hosting } : {}) },
    };
  });
  return JOBS.enrich_subdomains.result.parse({ signals });
}
