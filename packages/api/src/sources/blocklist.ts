import { registrableDomain } from "@willy/shared/site";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { settings } from "../db/schema";
import type { DbOrTx } from "../jobs/queue";

const BlocklistSchema = z.array(z.string());

/** The domain blocklist as stored, empty when unset or malformed. */
export async function readBlocklist(db: DbOrTx): Promise<string[]> {
  const [row] = await db
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, "domainBlocklist"));
  const parsed = BlocklistSchema.safeParse(row?.value ?? []);
  return parsed.success ? parsed.data : [];
}

/** Whether the domain's registrable domain is one a blocklist entry resolves to. */
export function isBlocklisted(domain: string, blocklist: string[]): boolean {
  const resolved = registrableDomain(domain);
  if (!("domain" in resolved)) return false;
  return blocklist.some((entry) => {
    const blocked = registrableDomain(entry);
    return "domain" in blocked && blocked.domain === resolved.domain;
  });
}
