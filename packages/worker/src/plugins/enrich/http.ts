import type { Signal } from "@willy/shared";
import { isNonCompanySite } from "@willy/shared/site";
import type { z } from "zod";
import { isParkingUrl } from "../../net/parking";
import { probeWeakTls } from "../../net/tls-probe";
import type { ToolCtx } from "../../tools/ctx";
import { httpx } from "../../tools/httpx";
import { STEPS } from "../step-schemas";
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

type Job = (typeof STEPS)["enrich_http"];

const RATE_LIMIT = 2;

/** Probes the site's home page and turns its response into hosting, CDN, TLS, tech and security signals stamped with the final URL; an app host is left to the subdomains step; a parking page or a site that never identifies one company gives nothing. */
export const enrichHttpWith =
  (deps: HostDeps) =>
  async (payload: z.infer<Job["payload"]>, ctx: ToolCtx): Promise<z.infer<Job["result"]>> => {
    const observedAt = new Date();
    const stamp = stamper("http", observedAt.toISOString());
    const domain = payload.domain.toLowerCase();
    const [home] = await httpx([domain], ctx, { techDetect: true, rateLimit: RATE_LIMIT });
    const finalUrl = home && (home.final_url ?? home.url);
    if (!home || !finalUrl || isParkingUrl(finalUrl)) {
      return STEPS.enrich_http.result.parse({ signals: [], finalUrl: null });
    }
    const host = answeringHost(home);
    const ownDomain = host !== null && underDomain(host, domain);
    if (!ownDomain && (!host || isNonCompanySite(host))) {
      return STEPS.enrich_http.result.parse({ signals: [], finalUrl });
    }

    const signals: Signal[] = hostingSignals(home, stamp, domain);
    if (home.cdn_name && home.cdn_type !== "cloud") {
      signals.push({
        type: "cdn",
        ...stamp(finalUrl, "medium"),
        evidence: clip(`cdn: ${home.cdn_name}`),
        value: { provider: home.cdn_name },
      });
    }
    const issuer = home.tls?.issuer_org?.[0] ?? home.tls?.issuer_cn;
    if (issuer) {
      signals.push({
        type: "tls_issuer",
        ...stamp(finalUrl, "strong"),
        evidence: clip(`TLS issuer: ${issuer}`),
        value: { issuer },
      });
    }
    for (const tech of home.tech ?? []) {
      signals.push({
        type: "tech",
        ...stamp(finalUrl, "medium"),
        evidence: clip(`httpx tech: ${tech}`),
        value: parseTech(tech),
      });
    }
    if (host && !(ownDomain && isAppHost(host, domain))) {
      const hosts = [{ host, url: finalUrl, tech: home.tech ?? [] }];
      const [security, eol] = await Promise.all([
        securitySignals(home, host, stamp, deps, ctx.signal, observedAt),
        eolSignals(hosts, deps.eol, stamp, ctx.signal),
      ]);
      signals.push(...security, ...eol);
    }
    return STEPS.enrich_http.result.parse({
      signals: signals.slice(0, 500),
      finalUrl,
    });
  };

export const enrichHttp = enrichHttpWith({
  tlsProbe: (h, s) => probeWeakTls(h, { signal: s }),
  eol: eolLookup,
});
