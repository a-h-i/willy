import { inArray, or } from "drizzle-orm";
import { z } from "zod";
import { registrableDomain } from "../companies/domain";
import { companies } from "../db/schema";
import type { DbOrTx } from "../jobs/queue";

export type ResolvedLead = { companyId: string; domain: string; name: string };

const isUuid = (id: string) => z.uuid().safeParse(id).success;

/** Each lead id as given, resolved by company id when it is a uuid, else by its registrable domain; null when no company matches. */
export async function resolveLeads(
  db: DbOrTx,
  ids: string[],
): Promise<Map<string, ResolvedLead | null>> {
  const domainOf = new Map<string, string | null>();
  for (const id of ids) {
    if (isUuid(id)) continue;
    const parsed = registrableDomain(id.trim());
    domainOf.set(id, "domain" in parsed ? parsed.domain : null);
  }
  const uuids = ids.filter(isUuid).map((id) => id.toLowerCase());
  const domains = [...domainOf.values()].filter((d): d is string => d !== null);
  const rows =
    uuids.length + domains.length === 0
      ? []
      : await db
          .select({ companyId: companies.id, domain: companies.domain, name: companies.name })
          .from(companies)
          .where(
            or(
              uuids.length > 0 ? inArray(companies.id, uuids) : undefined,
              domains.length > 0 ? inArray(companies.domain, domains) : undefined,
            ),
          );
  const byId = new Map(rows.map((r) => [r.companyId, r]));
  const byDomain = new Map(rows.map((r) => [r.domain, r]));
  return new Map(
    ids.map((id) => {
      const domain = domainOf.get(id);
      const found = isUuid(id) ? byId.get(id.toLowerCase()) : domain ? byDomain.get(domain) : null;
      return [id, found ?? null];
    }),
  );
}
