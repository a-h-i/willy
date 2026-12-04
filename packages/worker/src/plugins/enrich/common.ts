import type { EnrichStep, Signal, SignalStrength } from "@willy/shared";
import type { HttpxResult } from "../../tools/httpx";
import {
  firstMatch,
  HOSTING_CNAME_RULES,
  HOSTING_HEADER_RULES,
  HOSTING_SERVER_RULES,
  IP_OWNER_RULES,
} from "./rules";

export interface Hosting {
  provider: string;
  evidence: string;
  strength: SignalStrength;
}

/** Caps evidence text at the signal schema's limit. */
export const clip = (text: string) => text.slice(0, 500);

/** Builds the fields every signal of one step and run shares. */
export const stamper =
  (step: EnrichStep, observedAt: string) => (url: string, strength: SignalStrength) => ({
    step,
    url,
    observedAt,
    strength,
  });

/** Account names guessed from a company's domain label and name, kept when they match `pattern`. */
export function nameGuesses(domain: string, name: string, pattern: RegExp): string[] {
  const label =
    domain
      .toLowerCase()
      .replace(/^www\./, "")
      .split(".")[0] ?? "";
  const words = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  return [label, words.replaceAll(" ", ""), words.replaceAll(" ", "-")].filter((s) =>
    pattern.test(s),
  );
}

export const headerValue = (header: HttpxResult["header"], name: string): string | undefined => {
  const value = header?.[name];
  return typeof value === "string" ? value : undefined;
};

export const cnameEvidence = (host: string, target: string) => `CNAME ${host} → ${target}`;

/** Hosting providers evidenced by a CNAME target. */
export const hostingFromCname = (host: string, target: string): Hosting | undefined => {
  const rule = firstMatch(HOSTING_CNAME_RULES, target);
  return (
    rule && {
      provider: rule.provider,
      evidence: cnameEvidence(host, target),
      strength: rule.strength,
    }
  );
};

/** Hosting providers named by response headers and the server banner, deduplicated by provider. */
export function hostingFromResponse(r: HttpxResult): Hosting[] {
  const found: Hosting[] = [];
  for (const rule of HOSTING_HEADER_RULES) {
    const value = headerValue(r.header, rule.header);
    if (value !== undefined && rule.match.test(value)) {
      found.push({
        provider: rule.provider,
        evidence: clip(`${rule.header.replaceAll("_", "-")}: ${value}`),
        strength: rule.strength,
      });
    }
  }
  const server = headerValue(r.header, "server") ?? r.webserver ?? undefined;
  const byServer = server ? firstMatch(HOSTING_SERVER_RULES, server) : undefined;
  if (byServer) {
    found.push({
      provider: byServer.provider,
      evidence: clip(`server: ${server}`),
      strength: byServer.strength,
    });
  }
  if (r.cdn_type === "cloud" && r.cdn_name) {
    const owner = firstMatch(IP_OWNER_RULES, r.cdn_name);
    found.push({
      provider: owner?.provider ?? r.cdn_name,
      evidence: clip(`ip-owner ${r.cdn_name}`),
      strength: "medium",
    });
  }
  return found.filter((h, i) => found.findIndex((o) => o.provider === h.provider) === i);
}

/** The hostname a probe ended on, or null when its URL does not parse. */
export const answeringHost = (r: HttpxResult): string | null => {
  try {
    return new URL(r.final_url ?? r.url).hostname.toLowerCase();
  } catch {
    return null;
  }
};

export const underDomain = (host: string, domain: string) =>
  host === domain || host.endsWith(`.${domain}`);

export const hostingSignals = (
  r: HttpxResult,
  stamp: ReturnType<typeof stamper>,
  domain: string,
): Extract<Signal, { type: "hosting" }>[] => {
  const host = answeringHost(r);
  if (!host || !underDomain(host, domain)) return [];
  return hostingFromResponse(r).map((h) => ({
    type: "hosting",
    ...stamp(r.url, h.strength),
    evidence: h.evidence,
    value: { provider: h.provider, host },
  }));
};
