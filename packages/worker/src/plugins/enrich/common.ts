import {
  type EnrichStep,
  judgeSecurityHeaders,
  type Signal,
  type SignalStrength,
} from "@willy/shared";
import type { TlsWeakness } from "../../net/tls-probe";
import type { HttpxResult } from "../../tools/httpx";
import type { EolLookup } from "./eol";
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

export const APP_HOST_LABELS = ["app", "dashboard", "console", "portal"] as const;

/** Whether `host` is one of the fixed app hosts of `domain`. */
export const isAppHost = (host: string, domain: string): boolean =>
  APP_HOST_LABELS.some((label) => host === `${label}.${domain}`);

export const hostingSignals = (
  r: HttpxResult,
  stamp: ReturnType<typeof stamper>,
  domain: string,
): Extract<Signal, { type: "hosting" }>[] => {
  const host = answeringHost(r);
  if (!host || !underDomain(host, domain)) return [];
  return hostingFromResponse(r).map((h) => ({
    type: "hosting",
    ...stamp(r.final_url ?? r.url, h.strength),
    evidence: h.evidence,
    value: { provider: h.provider, host },
  }));
};

/** "Name:version" as reported by httpx tech detection. */
export const parseTech = (tech: string) => {
  const [name = tech, ...rest] = tech.split(":");
  const version = rest.join(":").trim();
  return { name: name.trim(), ...(version ? { version } : {}) };
};

/** Network modules of the steps that judge a host's headers, TLS and software versions. */
export interface HostDeps {
  eol: EolLookup;
  tlsProbe: (host: string, signal: AbortSignal) => Promise<TlsWeakness[]>;
}

/** httpx's header object as HTTP header names; repeated headers joined with ", ", other values dropped. */
export function headersOf(header: HttpxResult["header"]): Record<string, string> | undefined {
  if (!header || typeof header !== "object" || Array.isArray(header)) return undefined;
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(header)) {
    const joined =
      typeof value === "string"
        ? value
        : Array.isArray(value)
          ? value.filter((v): v is string => typeof v === "string").join(", ")
          : undefined;
    if (joined !== undefined) headers[name.toLowerCase().replaceAll("_", "-")] = joined;
  }
  return headers;
}

type TlsHostValue = Extract<Signal, { type: "tls_host" }>["value"];
const PROTOCOLS: Record<string, string> = {
  tls10: "tls1.0",
  tls11: "tls1.1",
  tls12: "tls1.2",
  tls13: "tls1.3",
};

/** A host's TLS protocol and certificate expiry; expiry only when `not_after` parses. */
export function tlsHostValue(
  host: string,
  tls: NonNullable<HttpxResult["tls"]>,
  observedAt: Date,
  weaknesses: TlsWeakness[],
): TlsHostValue {
  const raw = tls.tls_version ?? "";
  const key = raw.toLowerCase().replace(/[^a-z0-9]/g, "");
  const parsed = Date.parse(tls.not_after ?? "");
  return {
    host,
    protocol: PROTOCOLS[key] ?? raw,
    ...(Number.isFinite(parsed)
      ? {
          notAfter: new Date(parsed).toISOString(),
          daysLeft: Math.floor((parsed - observedAt.getTime()) / 86_400_000),
        }
      : {}),
    weaknesses,
  };
}

const JUDGED_STATUS = (status: number | null | undefined) =>
  status != null && ((status >= 200 && status < 300) || status === 401);

/** security_headers for a real answer and tls_host for a final https connection, both for `host`. */
export async function securitySignals(
  r: HttpxResult,
  host: string,
  stamp: ReturnType<typeof stamper>,
  deps: HostDeps,
  signal: AbortSignal,
  observedAt: Date,
): Promise<Signal[]> {
  const url = r.final_url ?? r.url;
  const https = url.toLowerCase().startsWith("https:");
  const signals: Signal[] = [];
  const headers = headersOf(r.header);
  if (headers && JUDGED_STATUS(r.status_code)) {
    signals.push({
      type: "security_headers",
      ...stamp(url, "strong"),
      value: judgeSecurityHeaders({ host, https, headers }),
    });
  }
  if (https && r.tls) {
    const weaknesses = await deps.tlsProbe(host, signal).catch(() => []);
    signals.push({
      type: "tls_host",
      ...stamp(url, "strong"),
      value: tlsHostValue(host, r.tls, observedAt, weaknesses),
    });
  }
  return signals;
}
