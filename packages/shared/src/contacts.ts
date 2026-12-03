import { z } from "zod";
import type { LeaderRole } from "./signals";

/** The kind of person a contact is, for choosing whom to write to. */
export const ContactRoleSchema = z.enum([
  "founder",
  "executive",
  "technical",
  "sales",
  "product",
  "other",
]);
export type ContactRole = z.infer<typeof ContactRoleSchema>;

/** Who put a URL on a contact. */
export const UrlSourceSchema = z.enum(["leader_signal", "user", "assistant"]);
export type UrlSource = z.infer<typeof UrlSourceSchema>;

/** Who set a contact's email. */
export const EmailSourceSchema = z.enum(["user", "assistant"]);
export type EmailSource = z.infer<typeof EmailSourceSchema>;

export const UrlKindSchema = z.enum(["linkedin", "x", "github", "company_site", "other"]);
export type UrlKind = z.infer<typeof UrlKindSchema>;

export const ScrapeStateSchema = z.enum(["blocked", "allowed"]);
export type ScrapeState = z.infer<typeof ScrapeStateSchema>;

/** One badge on a contact URL: `ref` is the signal key or the token name, `by` the user id. */
export interface ContactUrlSource {
  source: UrlSource;
  ref?: string;
  by?: string;
  seenAt: string;
}

/** A stored contact URL with its badges; a removed one stays stored but is never shown. */
export interface ContactUrl {
  url: string;
  sources: ContactUrlSource[];
  verified: boolean;
  removedAt?: string;
  removedBy?: string;
}

/** Hosts willy never fetches; a host matches itself and its subdomains. */
export const SCRAPE_BLOCKED_HOSTS = ["linkedin.com", "x.com", "twitter.com"];

const onHost = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);

const hostOf = (url: string): string | null => {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
};

/** The URL in one spelling: http(s) only, lowercase host without `www.`, no fragment, trailing slash or `utm_*` parameters; null when it is not an http(s) URL. */
export function normaliseUrl(input: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(input.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const host = parsed.host.toLowerCase().replace(/^www\./, "");
  for (const name of [...parsed.searchParams.keys()]) {
    if (name.toLowerCase().startsWith("utm_")) parsed.searchParams.delete(name);
  }
  const path = parsed.pathname.replace(/\/+$/, "");
  const search = parsed.searchParams.size > 0 ? `?${parsed.searchParams.toString()}` : "";
  return `${parsed.protocol}//${host}${path}${search}`;
}

/** What a URL points at, by its host; `company_site` for the company's domain or a subdomain. */
export function urlKind(url: string, companyDomain: string): UrlKind {
  const host = hostOf(url);
  if (!host) return "other";
  if (onHost(host, "linkedin.com")) return "linkedin";
  if (onHost(host, "x.com") || onHost(host, "twitter.com")) return "x";
  if (onHost(host, "github.com")) return "github";
  if (onHost(host, companyDomain.toLowerCase().replace(/^www\./, ""))) return "company_site";
  return "other";
}

/** `blocked` for a host in `SCRAPE_BLOCKED_HOSTS` or under one, else `allowed`. */
export function scrapeStateOf(url: string): ScrapeState {
  const host = hostOf(url);
  return host && SCRAPE_BLOCKED_HOSTS.some((h) => onHost(host, h)) ? "blocked" : "allowed";
}

/** A person's name folded for identity: NFKD, diacritics stripped, lowercase, whitespace collapsed. */
export function nameKey(name: string): string {
  return name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
}

/** Title words that make a contact a role kind, matched as whole words, case-insensitive; profile title keywords match at a word start (`startsWordIn`). */
export const TITLE_ROLE_KEYWORDS: Record<Exclude<ContactRole, "other">, string[]> = {
  founder: ["founder", "co-founder"],
  executive: ["ceo", "chief executive", "president", "managing director", "coo"],
  technical: [
    "cto",
    "chief technology",
    "vp engineering",
    "head of engineering",
    "engineering manager",
    "tech lead",
    "architect",
    "ciso",
    "head of security",
  ],
  sales: ["sales", "revenue", "business development", "cro"],
  product: ["product", "cpo"],
};

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** True when the keyword appears in the text at the start of a word, case-insensitive. */
export function startsWordIn(text: string, keyword: string): boolean {
  const k = keyword.trim();
  return k !== "" && new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(k)}`, "iu").test(text);
}

const LEADER_ROLE_KIND: Record<LeaderRole, ContactRole> = {
  founder: "founder",
  ceo: "executive",
  cto: "technical",
  other: "other",
};

const KEYWORD_PATTERNS = Object.entries(TITLE_ROLE_KEYWORDS).map(
  ([role, words]) =>
    [
      role as ContactRole,
      new RegExp(
        `(?<![\\p{L}\\p{N}])(?:${words.map(escapeRegExp).join("|")})(?![\\p{L}\\p{N}])`,
        "iu",
      ),
    ] as const,
);

/** The role kinds of a leader role and a title, in enum order; `["other"]` when neither gives one. */
export function roleKindsOf(
  leaderRole: LeaderRole | undefined,
  title: string | undefined,
): ContactRole[] {
  const kinds = new Set<ContactRole>();
  if (leaderRole && leaderRole !== "other") kinds.add(LEADER_ROLE_KIND[leaderRole]);
  if (title) {
    for (const [role, pattern] of KEYWORD_PATTERNS) if (pattern.test(title)) kinds.add(role);
  }
  const ordered = ContactRoleSchema.options.filter((r) => kinds.has(r));
  return ordered.length > 0 ? ordered : ["other"];
}

export const ContactUrlViewSchema = z.object({
  url: z.string(),
  kind: UrlKindSchema,
  scrape: ScrapeStateSchema,
  verified: z.boolean(),
  sources: z.array(z.object({ source: UrlSourceSchema, label: z.string(), seenAt: z.string() })),
});
export type ContactUrlView = z.infer<typeof ContactUrlViewSchema>;

export const ContactViewSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  title: z.string().nullable(),
  roleKinds: z.array(ContactRoleSchema),
  email: z.string().nullable(),
  emailSource: EmailSourceSchema.nullable(),
  knownPersonally: z.boolean(),
  urls: z.array(ContactUrlViewSchema),
  matchedProfiles: z.array(z.object({ id: z.uuid(), name: z.string() })),
  proposedFor: z.array(z.object({ roleKind: ContactRoleSchema, serviceSlug: z.string() })),
  updatedAt: z.string(),
});
export type ContactView = z.infer<typeof ContactViewSchema>;

export const ContactsViewSchema = z.object({
  contacts: z.array(ContactViewSchema),
  hidden: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      hiddenAt: z.string(),
      hiddenBy: z.object({ id: z.uuid(), name: z.string() }),
    }),
  ),
  peopleSearchUrl: z.string().nullable(),
});
export type ContactsView = z.infer<typeof ContactsViewSchema>;

/** A contact URL as a save takes it: http(s), at most 2 000 characters. */
export const ContactUrlInputSchema = z.url({ protocol: /^https?$/ }).max(2000);

/** The fields a contact save may send; a field left out is kept, `null` clears it. */
export const ContactFieldsSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  title: z.string().trim().max(200).nullable().optional(),
  roleKinds: z.array(ContactRoleSchema).min(1).optional(),
  email: z.email().nullable().optional(),
  addUrls: z.array(ContactUrlInputSchema).max(20).optional(),
  removeUrls: z.array(ContactUrlInputSchema).max(20).optional(),
  knownPersonally: z.boolean().optional(),
});
export type ContactFields = z.infer<typeof ContactFieldsSchema>;

/** A new contact, or one merged into the visible contact of the same name. */
export const ContactCreateSchema = ContactFieldsSchema.extend({
  name: z.string().trim().min(1).max(120),
});

/** One contact save: an edit with `contactId`, else a create that needs `name`. */
export const ContactSaveSchema = ContactFieldsSchema.extend({
  contactId: z.uuid().optional(),
}).refine((s) => s.contactId !== undefined || s.name !== undefined, {
  path: ["name"],
  message: "name is required without contactId",
});
export type ContactSave = z.infer<typeof ContactSaveSchema>;

export const ContactSaveResultSchema = z.object({
  contact: ContactViewSchema,
  created: z.boolean(),
  merged: z.boolean(),
  unchanged: z.boolean(),
});
export type ContactSaveResult = z.infer<typeof ContactSaveResultSchema>;

export const ContactUrlVerifySchema = z.object({ url: ContactUrlInputSchema });

export const ContactChangeResultSchema = z.object({ unchanged: z.boolean() });
