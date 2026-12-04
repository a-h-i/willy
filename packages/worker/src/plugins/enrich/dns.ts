import { JOBS, type Signal } from "@willy/shared";
import type { z } from "zod";
import type { ToolCtx } from "../../tools/ctx";
import { dnsx } from "../../tools/dnsx";
import { clip, cnameEvidence, hostingFromCname, stamper } from "./common";
import { allMatches, firstMatch, MX_RULES, NS_RULES, TXT_RULES } from "./rules";

type Job = (typeof JOBS)["enrich_dns"];

const MAX_ADDRESSES = 64;

/** DNS facts of the apex and www host as MX, TXT vendor, DNS host, CNAME and hosting signals, and the hosts' addresses. */
export async function enrichDns(
  payload: z.infer<Job["payload"]>,
  ctx: ToolCtx,
): Promise<z.infer<Job["result"]>> {
  const observedAt = new Date().toISOString();
  const stamp = stamper("dns", observedAt);
  const domain = payload.domain.toLowerCase();
  const apex = `https://${domain}`;
  const records = await dnsx(domain, ctx);
  const signals: Signal[] = [];

  const seen = new Set<string>();
  const once = (key: string) => !seen.has(key) && seen.add(key);

  for (const mx of records.mx) {
    const rule = firstMatch(MX_RULES, mx.host);
    if (rule && once(`mx:${rule.provider}`)) {
      signals.push({
        type: "mx_provider",
        ...stamp(apex, rule.strength),
        evidence: clip(`MX ${mx.priority ? `${mx.priority} ` : ""}${mx.host}`),
        value: { provider: rule.provider },
      });
    }
  }
  for (const txt of records.txt) {
    for (const rule of allMatches(TXT_RULES, txt)) {
      if (once(`txt:${rule.provider}`)) {
        signals.push({
          type: "txt_vendor",
          ...stamp(apex, rule.strength),
          evidence: clip(txt),
          value: { vendor: rule.provider },
        });
      }
    }
  }
  for (const ns of records.ns) {
    const rule = firstMatch(NS_RULES, ns);
    if (rule && once(`ns:${rule.provider}`)) {
      signals.push({
        type: "dns_host",
        ...stamp(apex, rule.strength),
        evidence: clip(`NS ${ns}`),
        value: { provider: rule.provider },
      });
    }
  }
  for (const { host, target } of records.cname) {
    const url = `https://${host}`;
    signals.push({
      type: "cname_target",
      ...stamp(url, "medium"),
      evidence: clip(cnameEvidence(host, target)),
      value: { host, target },
    });
    const hosting = hostingFromCname(host, target);
    if (hosting && once(`hosting:${hosting.provider}|${host}`)) {
      signals.push({
        type: "hosting",
        ...stamp(url, hosting.strength),
        evidence: clip(hosting.evidence),
        value: { provider: hosting.provider, host },
      });
    }
  }
  return JOBS.enrich_dns.result.parse({
    signals: signals.slice(0, 500),
    addresses: records.addresses.slice(0, MAX_ADDRESSES),
  });
}
