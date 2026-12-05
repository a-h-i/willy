import type { Signal } from "@willy/shared";
import { type SQL, sql } from "drizzle-orm";

const lowered = (prefix: string, field: string): SQL =>
  sql.raw(`'${prefix}:' || lower(trim(s.value->>'${field}'))`);

/** Per signal type, the trimmed, lower-cased Signals feature over `s.value`, or `null` when the type gives none; `job_post` expands per keyword elsewhere. */
export const FEATURE_SQL: { [T in Signal["type"]]: SQL | null } = {
  mx_provider: lowered("mx", "provider"),
  txt_vendor: lowered("txt", "vendor"),
  dns_host: lowered("dns", "provider"),
  hosting: lowered("hosting", "provider"),
  cdn: lowered("cdn", "provider"),
  tls_issuer: lowered("tls", "issuer"),
  tech: lowered("tech", "name"),
  subdomain: lowered("subdomain", "kind"),
  page: lowered("page", "kind"),
  infra_file: lowered("infra", "kind"),
  github_org: sql`'github:org'`,
  team_size: sql`'team:' || case
    when (s.value->>'count')::int <= 10 then '1-10'
    when (s.value->>'count')::int <= 50 then '11-50'
    when (s.value->>'count')::int <= 200 then '51-200'
    else '201+' end`,
  headquarters: lowered("hq", "country"),
  post: lowered("post", "role"),
  leader: lowered("leader", "role"),
  tender: sql`'tender:' || (s.value->>'role')`,
  cloud_host: sql`'cloud:' || lower(s.value->>'provider')`,
  status_history: sql`'status:' || case
    when (s.value->>'incidents90')::int = 0 then '0'
    when (s.value->>'incidents90')::int <= 2 then '1-2'
    else '3+' end`,
  trait: sql`'trait:' || lower(s.value->>'trait') || ':' || lower(s.value->>'answer')`,
  cname_target: null,
  robots_disallowed: null,
  founded: null,
  job_post: null,
  security_headers: null,
  tls_host: null,
  email_auth: null,
  dnssec: null,
  security_txt: null,
  eol_software: null,
};

/** Fact types whose evidence is any first-seen key of their type, so a refreshed value keeps its feature. */
export const FACT_KIND_TYPES = [
  "team_size",
  "headquarters",
  "leader",
] as const satisfies readonly Signal["type"][];
