import type { Signal } from "@willy/shared";
import type { z } from "zod";
import { probeWeakTls } from "../../net/tls-probe";
import type { ToolCtx } from "../../tools/ctx";
import { resolveHosts } from "../../tools/dnsx";
import { type HttpxResult, httpx } from "../../tools/httpx";
import { subfinder } from "../../tools/subfinder";
import { STEPS } from "../step-schemas";
import {
  APP_HOST_LABELS,
  answeringHost,
  clip,
  type HostDeps,
  type Hosting,
  hostingFromCname,
  hostingFromResponse,
  isAppHost,
  securitySignals,
  stamper,
  underDomain,
} from "./common";
import { eolLookup, eolSignals } from "./eol";

type Job = (typeof STEPS)["enrich_subdomains"];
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
  const hosts = [...new Set(found.map((h) => h.trim().toLowerCase()))].filter(
    (h) => HOST_PATTERN.test(h) && h.endsWith(`.${domain}`) && h !== `www.${domain}`,
  );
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

/** Probes of app hosts that do not send users to the main site and end on an app host, keyed by that host; first wins. */
export function appHostResponses(
  probed: HttpxResult[],
  domain: string,
  toMainSite: Set<string>,
): { host: string; r: HttpxResult }[] {
  const byHost = new Map<string, HttpxResult>();
  for (const r of probed) {
    const asked = hostOf(r.url);
    if (!asked || !isAppHost(asked, domain) || toMainSite.has(asked)) continue;
    const host = answeringHost(r);
    if (host && isAppHost(host, domain) && !byHost.has(host)) byHost.set(host, r);
  }
  return [...byHost].map(([host, r]) => ({ host, r }));
}

/** Finds subdomains passively, resolves the app hosts, probes a capped set and reports each one's kind and hosting, and each app host's headers, TLS and end-of-life software; an app host that redirects to the main site gets none of its own. */
export const enrichSubdomainsWith =
  (deps: HostDeps) =>
  async (payload: z.infer<Job["payload"]>, ctx: ToolCtx): Promise<z.infer<Job["result"]>> => {
    const observedAt = new Date();
    const stamp = stamper("subdomains", observedAt.toISOString());
    const domain = payload.domain.toLowerCase();
    const wildcardProbe = `willy-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}.${domain}`;
    const [found, looked] = await Promise.all([
      subfinder(domain, ctx),
      resolveHosts([...APP_HOST_LABELS.map((label) => `${label}.${domain}`), wildcardProbe], ctx),
    ]);
    const wildcard = looked.resolved.includes(wildcardProbe);
    const apps = wildcard ? { resolved: [], cname: [] } : looked;
    const hosts = pickHosts(domain, [...apps.resolved, ...found]);
    const probed = await httpx(hosts, ctx, { techDetect: true, rateLimit: RATE_LIMIT });
    const hostingOf = new Map<string, string>();
    const toMainSite = new Set<string>();
    const hostings = new Map<string, Extract<Signal, { type: "hosting" }>>();
    const addHosting = (host: string, h: Hosting) => {
      const key = `${h.provider}|${host}`;
      if (hostings.has(key)) return;
      hostings.set(key, {
        type: "hosting",
        ...stamp(`https://${host}`, h.strength),
        evidence: clip(h.evidence),
        value: { provider: h.provider, host },
      });
    };
    for (const r of probed) {
      const host = hostOf(r.url);
      if (!host) continue;
      const providers = hostingFromResponse(r);
      const provider = providers[0]?.provider;
      if (provider && !hostingOf.has(host)) hostingOf.set(host, provider);
      const answered = answeringHost(r);
      if (answered === domain || answered === `www.${domain}`) toMainSite.add(host);
      if (!answered || !underDomain(answered, domain)) continue;
      for (const h of providers) addHosting(answered, h);
    }
    for (const { host, target } of apps.cname) {
      if (toMainSite.has(host)) continue;
      const h = hostingFromCname(host, target);
      if (h) addHosting(host, h);
    }
    const subdomains: Signal[] = hosts.map((host) => {
      const kind = subdomainKind(host);
      const hosting = hostingOf.get(host);
      return {
        type: "subdomain",
        ...stamp(`https://${host}`, kind === "other" ? "weak" : "medium"),
        value: { host, kind, ...(hosting ? { hosting } : {}) },
      };
    });
    const appResponses = appHostResponses(probed, domain, toMainSite);
    const [security, eol] = await Promise.all([
      Promise.all(
        appResponses.map(({ host, r }) =>
          securitySignals(r, host, stamp, deps, ctx.signal, observedAt),
        ),
      ),
      eolSignals(
        appResponses.map(({ host, r }) => ({
          host,
          url: r.final_url ?? r.url,
          tech: r.tech ?? [],
        })),
        deps.eol,
        stamp,
        ctx.signal,
      ),
    ]);
    return STEPS.enrich_subdomains.result.parse({
      signals: [...subdomains, ...hostings.values(), ...security.flat(), ...eol],
    });
  };

export const enrichSubdomains = enrichSubdomainsWith({
  tlsProbe: (h, s) => probeWeakTls(h, { signal: s }),
  eol: eolLookup,
});
