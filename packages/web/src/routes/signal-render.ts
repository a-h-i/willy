import type { CitationView, LeadStatus, Signal } from "@willy/shared";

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
};

const RENDERERS: Renderers = {
  mx_provider: (v) => v.provider,
  txt_vendor: (v) => v.vendor,
  dns_host: (v) => v.provider,
  cname_target: (v) => `${v.host} → ${v.target}`,
  hosting: (v) => v.provider,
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
};

/** Human-readable value of a signal. */
export function renderSignalValue(signal: Signal): string {
  return (RENDERERS[signal.type] as (value: Signal["value"]) => string)(signal.value);
}

type Citation = CitationView;

/** What a citation shows: its value or excerpt, evidence line, source link and first-seen date. */
export function citationParts(c: Citation) {
  if (c.source === "page") {
    return {
      value: `${c.kind} page`,
      evidence: c.excerpt,
      url: c.url,
      date: c.fetchedAt.slice(0, 10),
      dateLabel: "fetched",
    };
  }
  return {
    value: renderSignalValue(c.signal),
    evidence: c.signal.evidence,
    url: c.signal.url,
    date: c.firstSeenAt.slice(0, 10),
    dateLabel: "first seen",
  };
}

/** The name of each lead state as the screens show it. */
export const STATUS_LABELS: Record<LeadStatus, string> = {
  new: "New",
  ready: "Ready",
  contacted: "Contacted",
  replied: "Replied",
  talking: "Talking",
  won: "Won",
  lost: "Lost",
  cold: "Cold",
  disqualified: "Disqualified",
  do_not_contact: "Do not contact",
};

/** Sentence for why a re-qualify request skipped a service. */
export const SKIP_REASONS = {
  running: "already being qualified",
} as const;
