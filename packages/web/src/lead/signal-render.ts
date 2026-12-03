import type { FactsProviderName, Signal } from "@willy/shared";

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
};

export const PROVIDER_LABELS: Record<FactsProviderName, string> = {
  "search-gemini": "Web search + Gemini",
  "search-local": "Web search + local model",
  wikidata: "Wikidata",
  site: "Company site data",
  pages: "Company pages + local model",
};

/** A whole number with thousands separators. */
export const formatCount = (n: number) => n.toLocaleString("en");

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
};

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

/** Sentence for why a re-qualify request skipped a service. */
export const SKIP_REASONS = {
  running: "already being qualified",
} as const;
