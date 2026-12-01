import { z } from "zod";

export const EnrichStepSchema = z.enum(["dns", "http", "pages", "subdomains", "jobs", "github"]);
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
]);
export type PageKind = z.infer<typeof PageKindSchema>;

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
  signal("hosting", z.object({ provider: z.string() })),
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
  hosting: (v) => [v.provider],
  cdn: (v) => [v.provider],
  tls_issuer: (v) => [v.issuer],
  tech: (v) => [v.name],
  subdomain: (v) => [v.host],
  page: (v) => [v.kind],
  robots_disallowed: (v) => [v.path],
  job_post: (v) => [v.board, v.title, v.location ?? ""],
  github_org: (v) => [v.login],
  infra_file: (v) => [v.repo, v.path],
};

/** Stable identity of a signal: its type plus the trimmed, lower-cased identity fields. */
export function signalKey(s: Pick<Signal, "type" | "value">): string {
  const parts = (IDENTITY[s.type] as (v: unknown) => (string | undefined)[])(s.value);
  return `${s.type}:${parts.map((p) => (p ?? "").trim().toLowerCase()).join("|")}`;
}
