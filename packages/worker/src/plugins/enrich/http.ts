import { JOBS, type Signal } from "@willy/shared";
import type { z } from "zod";
import { probeWeakTls } from "../../net/tls-probe";
import type { ToolCtx } from "../../tools/ctx";
import { httpx } from "../../tools/httpx";
import {
  answeringHost,
  clip,
  type HostDeps,
  hostingSignals,
  isAppHost,
  parseTech,
  securitySignals,
  stamper,
  underDomain,
} from "./common";
import { eolLookup, eolSignals } from "./eol";

type Job = (typeof JOBS)["enrich_http"];

const RATE_LIMIT = 2;

/** Probes the site's home page and turns its response into hosting, CDN, TLS, tech and security signals; an app host is left to the subdomains step. */
export const enrichHttpWith =
  (deps: HostDeps) =>
  async (payload: z.infer<Job["payload"]>, ctx: ToolCtx): Promise<z.infer<Job["result"]>> => {
    const observedAt = new Date();
    const stamp = stamper("http", observedAt.toISOString());
    const domain = payload.domain.toLowerCase();
    const [home] = await httpx([domain], ctx, { techDetect: true, rateLimit: RATE_LIMIT });
    if (!home) return JOBS.enrich_http.result.parse({ signals: [], finalUrl: null });

    const signals: Signal[] = hostingSignals(home, stamp, domain);
    if (home.cdn_name && home.cdn_type !== "cloud") {
      signals.push({
        type: "cdn",
        ...stamp(home.url, "medium"),
        evidence: clip(`cdn: ${home.cdn_name}`),
        value: { provider: home.cdn_name },
      });
    }
    const issuer = home.tls?.issuer_org?.[0] ?? home.tls?.issuer_cn;
    if (issuer) {
      signals.push({
        type: "tls_issuer",
        ...stamp(home.url, "strong"),
        evidence: clip(`TLS issuer: ${issuer}`),
        value: { issuer },
      });
    }
    for (const tech of home.tech ?? []) {
      signals.push({
        type: "tech",
        ...stamp(home.url, "medium"),
        evidence: clip(`httpx tech: ${tech}`),
        value: parseTech(tech),
      });
    }
    const host = answeringHost(home);
    if (host && underDomain(host, domain) && !isAppHost(host, domain)) {
      const judged = [{ host, url: home.final_url ?? home.url, tech: home.tech ?? [] }];
      const [security, eol] = await Promise.all([
        securitySignals(home, host, stamp, deps, ctx.signal, observedAt),
        eolSignals(judged, deps.eol, stamp, ctx.signal),
      ]);
      signals.push(...security, ...eol);
    }
    return JOBS.enrich_http.result.parse({
      signals: signals.slice(0, 500),
      finalUrl: home.final_url ?? home.url,
    });
  };

export const enrichHttp = enrichHttpWith({
  tlsProbe: (h, s) => probeWeakTls(h, { signal: s }),
  eol: eolLookup,
});
