import type { SecurityHeaderKey } from "./security-headers";
import type { FactsProviderName, Signal } from "./signals";
import { TRAIT_MENU } from "./traits";

type SignalOf<T extends Signal["type"]> = Extract<Signal, { type: T }>["value"];
type Renderers = { [T in Signal["type"]]: (value: SignalOf<T>) => string };

export const SIGNAL_LABELS: Record<Signal["type"], string> = {
  mx_provider: "Mail provider",
  txt_vendor: "TXT vendor",
  dns_host: "DNS host",
  cname_target: "CNAME target",
  hosting: "Hosting",
  cdn: "CDN",
  tls_issuer: "TLS issuer",
  tech: "Technology",
  subdomain: "Subdomain",
  page: "Page",
  robots_disallowed: "robots.txt disallow",
  job_post: "Job post",
  github_org: "GitHub org",
  infra_file: "Infra file",
  team_size: "Team size",
  headquarters: "Headquarters",
  founded: "Founded",
  leader: "Leader",
  post: "Post",
  tender: "Tender",
  cloud_host: "Cloud host",
  security_headers: "Security headers",
  tls_host: "TLS",
  email_auth: "Email authentication",
  dnssec: "DNSSEC",
  security_txt: "security.txt",
  eol_software: "End-of-life software",
  status_history: "Status page history",
  trait: "Trait",
};

export const PROVIDER_LABELS: Record<FactsProviderName, string> = {
  "search-remote": "Web search + remote model",
  "search-local": "Web search + local model",
  wikidata: "Wikidata",
  site: "Company site data",
  pages: "Company pages + local model",
};

/** A whole number with thousands separators. */
export const formatCount = (n: number) => n.toLocaleString("en");

const HEADER_NAMES: Record<SecurityHeaderKey, string> = {
  hsts: "HSTS",
  csp: "CSP",
  frame: "framing",
  xcto: "nosniff",
  referrer: "Referrer",
  permissions: "Permissions",
  cookies: "cookies",
};

const WEAKNESS_PREFIX: Record<SecurityHeaderKey, string> = {
  hsts: "hsts:",
  csp: "csp:",
  frame: "frame:",
  xcto: "xcto:",
  referrer: "referrer:",
  permissions: "permissions:",
  cookies: "cookie:",
};

const TLS_ACCEPTED: Record<string, string> = {
  "tls:legacy-1.0": "TLS 1.0",
  "tls:legacy-1.1": "TLS 1.1",
  "tls:3des": "3DES",
  "tls:cbc-sha1": "CBC-SHA1",
};

const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;

function renderSecurityHeaders(v: SignalOf<"security_headers">): string {
  const weak = v.weak.map((key) => {
    const reasons = v.weaknesses
      .filter((w) => w.startsWith(WEAKNESS_PREFIX[key]))
      .map((w) => w.slice(WEAKNESS_PREFIX[key].length));
    return reasons.length > 0 ? `${HEADER_NAMES[key]} (${reasons.join(", ")})` : HEADER_NAMES[key];
  });
  return [
    `${v.host} ${v.score}/100`,
    v.missing.length > 0 && `missing ${v.missing.map((key) => HEADER_NAMES[key]).join(", ")}`,
    weak.length > 0 && `weak ${weak.join(", ")}`,
    v.leaks.length > 0 && `leaks ${v.leaks.join(", ")}`,
  ]
    .filter(Boolean)
    .join(" · ");
}

const STATUS_VENDOR_LABELS = {
  statuspage: "Statuspage",
  betterstack: "Better Stack",
  incidentio: "incident.io",
} as const;

function renderStatusHistory(v: SignalOf<"status_history">): string {
  const parts = [
    `${v.incidents90} incidents in 90 days`,
    `${v.incidents30} in 30`,
    v.lastIncidentDays !== null && `last ${v.lastIncidentDays} days ago`,
    v.longestHours90 !== null && `longest ${v.longestHours90} h`,
  ].filter(Boolean);
  return `${STATUS_VENDOR_LABELS[v.vendor]} · ${parts.join(", ")}`;
}

function renderTlsHost(v: SignalOf<"tls_host">): string {
  const protocol = v.protocol.replace(/^tls(\d)\.(\d)$/i, "TLS $1.$2");
  const expiry =
    v.daysLeft === undefined
      ? undefined
      : v.daysLeft >= 0
        ? `expires in ${plural(v.daysLeft, "day")}`
        : `expired ${plural(-v.daysLeft, "day")} ago`;
  const accepted = v.weaknesses.map((w) => TLS_ACCEPTED[w] ?? w.replace(/^tls:/, ""));
  return [`${v.host} ${protocol}`, expiry, accepted.length > 0 && `accepts ${accepted.join(", ")}`]
    .filter(Boolean)
    .join(" · ");
}

const RENDERERS: Renderers = {
  mx_provider: (v) => v.provider,
  txt_vendor: (v) => v.vendor,
  dns_host: (v) => v.provider,
  cname_target: (v) => `${v.host} → ${v.target}`,
  hosting: (v) => `${v.provider} on ${v.host}`,
  cdn: (v) => v.provider,
  tls_issuer: (v) => v.issuer,
  tech: (v) => [v.name, v.version, v.category && `(${v.category})`].filter(Boolean).join(" "),
  subdomain: (v) => `${v.host} (${v.kind}${v.hosting ? `, ${v.hosting}` : ""})`,
  page: (v) => (v.title ? `${v.kind}: ${v.title}` : v.kind),
  robots_disallowed: (v) => v.path,
  job_post: (v) =>
    `${v.title}${v.location ? ` — ${v.location}` : ""}${
      v.keywords.length > 0 ? ` [${v.keywords.join(", ")}]` : ""
    }`,
  github_org: (v) =>
    `${v.login}: ${v.publicRepos} repos${v.languages.length > 0 ? ` (${v.languages.join(", ")})` : ""}`,
  infra_file: (v) => `${v.repo}/${v.path} (${v.kind})`,
  team_size: (v) => {
    const people =
      v.min !== undefined && v.max !== undefined
        ? `${formatCount(v.min)}–${formatCount(v.max)} people`
        : `${formatCount(v.count)} people`;
    return v.asOf ? `${people} · as of ${v.asOf}` : people;
  },
  headquarters: (v) => (v.city ? `${v.city}, ${v.country}` : v.country),
  founded: (v) => String(v.year),
  leader: (v) => `${v.name} — ${v.role}`,
  post: (v) => {
    const by = [v.author, v.role === "unknown" ? undefined : `(${v.role})`]
      .filter(Boolean)
      .join(" ");
    return `${v.title}${by ? ` — ${by}` : ""}, ${v.platform}`;
  },
  tender: (v) =>
    [
      v.title,
      v.valueAmount !== undefined &&
        [formatCount(v.valueAmount), v.currency].filter(Boolean).join(" "),
      v.deadline && `deadline ${v.deadline.slice(0, 10)}`,
    ]
      .filter(Boolean)
      .join(" · "),
  cloud_host: (v) => `${v.provider} ${v.region} (${v.area})`,
  security_headers: renderSecurityHeaders,
  tls_host: renderTlsHost,
  email_auth: (v) =>
    `DMARC ${v.dmarc ?? "unknown"}${v.dmarcPct === undefined ? "" : ` (pct ${v.dmarcPct})`} · SPF ${v.spf}`,
  dnssec: (v) => (v.signed ? "signed" : "not signed"),
  security_txt: (v) =>
    v.present
      ? [`present on ${v.host}`, !v.contact && "no contact", v.expired && "expired"]
          .filter(Boolean)
          .join(" · ")
      : `none on ${v.host}`,
  eol_software: (v) =>
    `${v.product} ${v.version} on ${v.host} · ${
      v.isEol ? `end of life${v.eolFrom ? ` since ${v.eolFrom}` : ""}` : "supported"
    }`,
  status_history: renderStatusHistory,
  trait: (v) => {
    const { label, list } = TRAIT_MENU[v.trait];
    return `${label}: ${list || v.trait === "stage" ? answerLabel(v.answer) : v.answer}`;
  },
};

const ANSWER_LABELS: Record<string, string> = {
  soc2: "SOC 2",
  iso27001: "ISO 27001",
  gdpr_dpa: "GDPR DPA",
  enterprise: "Enterprise customers",
  pre_seed: "Pre-seed",
  series_a: "Series A",
  series_b_plus: "Series B+",
};

const answerLabel = (answer: string) =>
  ANSWER_LABELS[answer] ?? answer.charAt(0).toUpperCase() + answer.slice(1);

/** The provider of a fact or leader signal, which the signal list shows as a chip. */
export function providerLabel(signal: Signal): string | undefined {
  return signal.type === "team_size" ||
    signal.type === "headquarters" ||
    signal.type === "founded" ||
    signal.type === "leader"
    ? PROVIDER_LABELS[signal.value.provider]
    : undefined;
}

/** Human-readable value of a signal. */
export function renderSignalValue(signal: Signal): string {
  return (RENDERERS[signal.type] as (value: Signal["value"]) => string)(signal.value);
}
