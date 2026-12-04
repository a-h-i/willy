import { JOBS, type Signal } from "@willy/shared";
import type { z } from "zod";
import type { ToolCtx } from "../../tools/ctx";
import { httpx } from "../../tools/httpx";
import { clip, hostingSignals, stamper } from "./common";

type Job = (typeof JOBS)["enrich_http"];

const RATE_LIMIT = 2;

/** "Name:version" as reported by httpx tech detection. */
const parseTech = (tech: string) => {
  const [name = tech, ...rest] = tech.split(":");
  const version = rest.join(":").trim();
  return { name: name.trim(), ...(version ? { version } : {}) };
};

/** Probes the site's home page and turns its response into hosting, CDN, TLS and tech signals. */
export async function enrichHttp(
  payload: z.infer<Job["payload"]>,
  ctx: ToolCtx,
): Promise<z.infer<Job["result"]>> {
  const stamp = stamper("http", new Date().toISOString());
  const [home] = await httpx([payload.domain.toLowerCase()], ctx, {
    techDetect: true,
    rateLimit: RATE_LIMIT,
  });
  if (!home) return JOBS.enrich_http.result.parse({ signals: [], finalUrl: null });

  const signals: Signal[] = hostingSignals(home, stamp, payload.domain.toLowerCase());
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
  return JOBS.enrich_http.result.parse({
    signals: signals.slice(0, 500),
    finalUrl: home.final_url ?? home.url,
  });
}
