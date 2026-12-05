import { z } from "zod";
import { CloudAreaSchema } from "./cloud";
import { SECURITY_HEADER_KEYS } from "./security-headers";
import { TenderRecordSchema } from "./tenders";
import { isTraitAnswer, TRAITS } from "./traits";

export const EnrichStepSchema = z.enum([
  "dns",
  "http",
  "pages",
  "subdomains",
  "jobs",
  "github",
  "search",
  "facts",
  "posts",
  "tenders",
  "cloud",
  "research",
  "status",
]);
export type EnrichStep = z.infer<typeof EnrichStepSchema>;

export const SignalStrengthSchema = z.enum(["strong", "medium", "weak"]);
export type SignalStrength = z.infer<typeof SignalStrengthSchema>;

export const PageKindSchema = z.enum([
  "home",
  "security",
  "trust",
  "subprocessors",
  "privacy",
  "careers",
  "about",
  "team",
  "status",
  "search",
  "sitemap",
]);
export type PageKind = z.infer<typeof PageKindSchema>;

export const FactKindSchema = z.enum(["team_size", "headquarters", "founded", "leader"]);
export type FactKind = z.infer<typeof FactKindSchema>;

/** Where a fact came from; `search-remote` is a stored provider nothing writes. */
export const FactsProviderNameSchema = z.enum([
  "search-remote",
  "search-local",
  "wikidata",
  "site",
  "pages",
]);
export type FactsProviderName = z.infer<typeof FactsProviderNameSchema>;

export const LeaderRoleSchema = z.enum(["founder", "ceo", "cto", "other"]);
export type LeaderRole = z.infer<typeof LeaderRoleSchema>;

export const PostRoleSchema = z.enum(["founder", "ceo", "cto", "team", "company", "unknown"]);
export type PostRole = z.infer<typeof PostRoleSchema>;

export const PostPlatformSchema = z.enum([
  "blog",
  "hn",
  "bluesky",
  "mastodon",
  "substack",
  "search",
]);
export type PostPlatform = z.infer<typeof PostPlatformSchema>;

export const StatusVendorSchema = z.enum(["statuspage", "betterstack", "incidentio"]);
export type StatusVendor = z.infer<typeof StatusVendorSchema>;

export const StatusHistorySchema = z.object({
  vendor: StatusVendorSchema,
  incidents30: z.number().int().min(0),
  incidents90: z.number().int().min(0),
  lastIncidentDays: z.number().int().min(0).nullable(),
  longestHours90: z.number().int().min(0).nullable(),
});

const FactSourcesSchema = z.array(z.string()).min(1).max(5);

const signal = <T extends string, V extends z.ZodType>(type: T, value: V) =>
  z.object({
    type: z.literal(type),
    step: EnrichStepSchema,
    url: z.string(),
    observedAt: z.iso.datetime(),
    strength: SignalStrengthSchema,
    evidence: z.string().max(500).optional(),
    value,
  });

export const SignalSchema = z.discriminatedUnion("type", [
  signal("mx_provider", z.object({ provider: z.string() })),
  signal("txt_vendor", z.object({ vendor: z.string() })),
  signal("dns_host", z.object({ provider: z.string() })),
  signal("cname_target", z.object({ host: z.string(), target: z.string() })),
  signal("hosting", z.object({ provider: z.string(), host: z.string() })),
  signal("cdn", z.object({ provider: z.string() })),
  signal("tls_issuer", z.object({ issuer: z.string() })),
  signal(
    "tech",
    z.object({ name: z.string(), category: z.string().optional(), version: z.string().optional() }),
  ),
  signal(
    "subdomain",
    z.object({
      host: z.string(),
      kind: z.enum(["status", "trust", "docs", "app", "other"]),
      hosting: z.string().optional(),
    }),
  ),
  signal(
    "page",
    z.object({
      kind: PageKindSchema,
      title: z.string().optional(),
    }),
  ),
  signal("robots_disallowed", z.object({ path: z.string() })),
  signal(
    "job_post",
    z.object({
      board: z.enum(["greenhouse", "lever", "ashby", "workable"]),
      title: z.string(),
      location: z.string().optional(),
      keywords: z.array(z.string()),
    }),
  ),
  signal(
    "github_org",
    z.object({ login: z.string(), publicRepos: z.number().int(), languages: z.array(z.string()) }),
  ),
  signal(
    "infra_file",
    z.object({
      repo: z.string(),
      path: z.string(),
      kind: z.enum([
        "dockerfile",
        "kubernetes",
        "terraform",
        "vercel",
        "netlify",
        "compose",
        "helm",
      ]),
    }),
  ),
  signal(
    "team_size",
    z.object({
      count: z.number().int().min(1),
      min: z.number().int().min(1).optional(),
      max: z.number().int().min(1).optional(),
      asOf: z.iso.date().optional(),
      provider: FactsProviderNameSchema,
      sources: FactSourcesSchema,
    }),
  ),
  signal(
    "headquarters",
    z.object({
      country: z.string().regex(/^[A-Z]{2}$/),
      city: z.string().max(100).optional(),
      provider: FactsProviderNameSchema,
      sources: FactSourcesSchema,
    }),
  ),
  signal(
    "founded",
    z.object({
      year: z.number().int().min(1800).max(2100),
      provider: FactsProviderNameSchema,
      sources: FactSourcesSchema,
    }),
  ),
  signal(
    "leader",
    z.object({
      name: z.string().min(1).max(120),
      role: LeaderRoleSchema,
      provider: FactsProviderNameSchema,
      sources: FactSourcesSchema,
    }),
  ),
  signal(
    "post",
    z.object({
      platform: PostPlatformSchema,
      title: z.string().max(300),
      author: z.string().max(120).optional(),
      role: PostRoleSchema,
      publishedAt: z.iso.datetime().optional(),
    }),
  ),
  signal("tender", TenderRecordSchema.omit({ url: true, publishedAt: true })),
  signal(
    "cloud_host",
    z.object({
      provider: z.enum(["AWS", "Azure", "Google Cloud"]),
      region: z.string(),
      area: CloudAreaSchema,
      host: z.string(),
    }),
  ),
  signal(
    "security_headers",
    z.object({
      host: z.string(),
      https: z.boolean(),
      score: z.number().int().min(0).max(100),
      missing: z.array(z.enum(SECURITY_HEADER_KEYS)),
      weak: z.array(z.enum(SECURITY_HEADER_KEYS)),
      weaknesses: z.array(z.string()),
      cookies: z.number().int().min(0),
      leaks: z.array(z.string()),
    }),
  ),
  signal(
    "tls_host",
    z.object({
      host: z.string(),
      protocol: z.string(),
      notAfter: z.string().optional(),
      daysLeft: z.number().int().optional(),
      weaknesses: z.array(z.string()),
    }),
  ),
  signal(
    "email_auth",
    z.object({
      dmarc: z.enum(["missing", "invalid", "none", "quarantine", "reject"]).optional(),
      dmarcPct: z.number().int().min(0).max(100).optional(),
      spf: z.enum([
        "missing",
        "multiple",
        "pass-all",
        "neutral",
        "softfail",
        "hardfail",
        "no-all",
        "redirect",
      ]),
    }),
  ),
  signal("dnssec", z.object({ signed: z.boolean() })),
  signal(
    "security_txt",
    z.object({
      host: z.string(),
      present: z.boolean(),
      expired: z.boolean(),
      contact: z.boolean(),
    }),
  ),
  signal(
    "eol_software",
    z.object({
      host: z.string(),
      product: z.string(),
      version: z.string(),
      cycle: z.string(),
      isEol: z.boolean(),
      eolFrom: z.string().optional(),
    }),
  ),
  signal("status_history", StatusHistorySchema),
  signal(
    "trait",
    z
      .object({
        trait: z.enum(TRAITS),
        answer: z.string(),
        sources: z.array(z.string()).max(20),
      })
      .refine((v) => isTraitAnswer(v.trait, v.answer), { path: ["answer"] })
      .refine((v) => v.trait !== "compliance" || v.sources.length > 0, { path: ["sources"] }),
  ),
]);
export type Signal = z.infer<typeof SignalSchema>;

export const SignalTypeSchema = z.enum(
  SignalSchema.options.map((o) => o.shape.type.value) as [Signal["type"], ...Signal["type"][]],
);

type SignalValue<T extends Signal["type"]> = Extract<Signal, { type: T }>["value"];

const IDENTITY: { [T in Signal["type"]]: (v: SignalValue<T>) => (string | undefined)[] } = {
  mx_provider: (v) => [v.provider],
  txt_vendor: (v) => [v.vendor],
  dns_host: (v) => [v.provider],
  cname_target: (v) => [v.host],
  hosting: (v) => [v.provider, v.host],
  cdn: (v) => [v.provider],
  tls_issuer: (v) => [v.issuer],
  tech: (v) => [v.name],
  subdomain: (v) => [v.host],
  page: (v) => [v.kind],
  robots_disallowed: (v) => [v.path],
  job_post: (v) => [v.board, v.title, v.location ?? ""],
  github_org: (v) => [v.login],
  infra_file: (v) => [v.repo, v.path],
  team_size: (v) => [String(v.count)],
  headquarters: (v) => [v.country],
  founded: (v) => [String(v.year)],
  leader: (v) => [v.name],
  post: () => [],
  tender: (v) => [v.source, v.noticeId, v.role],
  cloud_host: (v) => [v.provider, v.region, v.host],
  security_headers: (v) => [v.host],
  tls_host: (v) => [v.host],
  email_auth: () => [],
  dnssec: () => [],
  security_txt: () => [],
  eol_software: (v) => [v.product, v.host],
  status_history: () => [],
  trait: () => [],
};

export const FACT_SIGNAL_TYPES = ["team_size", "headquarters", "founded"] as const;
export const PERSON_SIGNAL_TYPES = ["leader"] as const;

/** Stable identity of a signal: its type plus the trimmed, lower-cased identity fields; a post is keyed by its trimmed URL. */
export function signalKey(s: Pick<Signal, "type" | "value" | "url">): string {
  if (s.type === "post") return `post:${s.url.trim()}`;
  if (s.type === "trait") {
    const { trait, answer } = s.value as SignalValue<"trait">;
    return `trait:${trait}:${answer}`;
  }
  const parts = (IDENTITY[s.type] as (v: unknown) => (string | undefined)[])(s.value);
  return `${s.type}:${parts.map((p) => (p ?? "").trim().toLowerCase()).join("|")}`;
}
