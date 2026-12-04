import type { Signal } from "@willy/shared";

type EmailAuth = Extract<Signal, { type: "email_auth" }>["value"];

const POLICIES = ["none", "quarantine", "reject"] as const;
const SPF_ALL: Record<string, EmailAuth["spf"]> = {
  "": "pass-all",
  "+": "pass-all",
  "?": "neutral",
  "~": "softfail",
  "-": "hardfail",
};

const startsWith = (record: string, prefix: string) =>
  new RegExp(`^${prefix}(\\s|;|$)`, "i").test(record.trim());

function dmarcOf(records: string[]): Pick<EmailAuth, "dmarc" | "dmarcPct"> {
  const found = records.filter((r) => startsWith(r, "v=DMARC1"));
  if (found.length === 0) return { dmarc: "missing" };
  const tags = new Map<string, string>();
  for (const part of (found[0] ?? "").split(";")) {
    const [key, ...rest] = part.split("=");
    if (key && rest.length > 0) tags.set(key.trim().toLowerCase(), rest.join("=").trim());
  }
  const policy = POLICIES.find((p) => p === tags.get("p")?.toLowerCase());
  if (found.length > 1 || !policy) return { dmarc: "invalid" };
  const pct = /^\d+$/.test(tags.get("pct") ?? "") ? Number(tags.get("pct")) : 100;
  return pct < 100 && pct >= 0 ? { dmarc: policy, dmarcPct: pct } : { dmarc: policy };
}

function spfOf(apexTxt: string[]): EmailAuth["spf"] {
  const found = apexTxt.filter((r) => startsWith(r, "v=spf1"));
  if (found.length === 0) return "missing";
  if (found.length > 1) return "multiple";
  const terms = (found[0] ?? "").trim().split(/\s+/).slice(1);
  for (const term of terms) {
    const all = /^([+\-~?]?)all$/i.exec(term);
    if (all) return SPF_ALL[all[1] ?? ""] ?? "no-all";
  }
  return terms.some((t) => /^redirect=/i.test(t)) ? "redirect" : "no-all";
}

/** The email_auth value from the apex TXT records and the `_dmarc` TXT records; `dmarc` is left out when that lookup failed. */
export function emailAuthOf(apexTxt: string[], dmarcTxt: string[] | undefined): EmailAuth {
  const spf = spfOf(apexTxt);
  return dmarcTxt === undefined ? { spf } : { ...dmarcOf(dmarcTxt), spf };
}
