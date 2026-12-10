import type { Signal } from "@willy/shared";
import type { z } from "zod";
import { dsSigned } from "../../net/dnssec";
import type { ToolCtx } from "../../tools/ctx";
import { dmarcRecords, dnsx } from "../../tools/dnsx";
import { STEPS } from "../step-schemas";
import { clip, cnameEvidence, hostingFromCname, stamper } from "./common";
import { emailAuthOf } from "./email-auth";
import { allMatches, firstMatch, MX_RULES, NS_RULES, TXT_RULES } from "./rules";

type Job = (typeof STEPS)["enrich_dns"];

const MAX_ADDRESSES = 64;

export interface DnsDeps {
  dnssec: (domain: string, signal: AbortSignal) => Promise<boolean | undefined>;
  dmarc: (domain: string, ctx: ToolCtx) => Promise<string[] | undefined>;
}

/** The dns step over the given DNSSEC and DMARC lookups. */
export const enrichDnsWith =
  (deps: DnsDeps) =>
  async (payload: z.infer<Job["payload"]>, ctx: ToolCtx): Promise<z.infer<Job["result"]>> => {
    const observedAt = new Date().toISOString();
    const stamp = stamper("dns", observedAt);
    const domain = payload.domain.toLowerCase();
    const apex = `https://${domain}`;
    const [records, dmarc, signed] = await Promise.all([
      dnsx(domain, ctx),
      deps.dmarc(domain, ctx).catch(() => undefined),
      deps.dnssec(domain, ctx.signal).catch(() => undefined),
    ]);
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
    if (records.apexAnswered) {
      signals.push({
        type: "email_auth",
        ...stamp(apex, "strong"),
        value: emailAuthOf(records.txt, dmarc),
      });
    }
    if (signed !== undefined) {
      signals.push({ type: "dnssec", ...stamp(apex, "strong"), value: { signed } });
    }
    return STEPS.enrich_dns.result.parse({
      signals: signals.slice(0, 500),
      addresses: records.addresses.slice(0, MAX_ADDRESSES),
    });
  };

/** DNS facts of the apex and www host as MX, TXT vendor, DNS host, CNAME, hosting, email authentication and DNSSEC signals, and the hosts' addresses. */
export const enrichDns = enrichDnsWith({
  dnssec: (domain, signal) => dsSigned(domain, { signal }),
  dmarc: dmarcRecords,
});
