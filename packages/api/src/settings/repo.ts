import { type LeadSettings, type LeadSettingsPatch, LeadSettingsSchema } from "@willy/shared";
import { eq } from "drizzle-orm";
import { settings } from "../db/schema";
import type { DbOrTx } from "../jobs/queue";
import { touch } from "../live/touch";

const LEAD_SETTINGS = "leadSettings";

async function read(db: DbOrTx, key: string): Promise<unknown> {
  const [row] = await db
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, key));
  return row?.value;
}

async function write(db: DbOrTx, key: string, value: unknown): Promise<void> {
  await db
    .insert(settings)
    .values({ key, value })
    .onConflictDoUpdate({ target: settings.key, set: { value } });
}

/** The lead settings, with defaults for anything not stored or invalid. */
export async function getLeadSettings(db: DbOrTx): Promise<LeadSettings> {
  const parsed = LeadSettingsSchema.safeParse((await read(db, LEAD_SETTINGS)) ?? {});
  return parsed.success ? parsed.data : LeadSettingsSchema.parse({});
}

/** Merges the patch's keys into the stored lead settings under the row lock; returns the result. */
export async function putLeadSettings(db: DbOrTx, patch: LeadSettingsPatch): Promise<LeadSettings> {
  return db.transaction(async (tx) => {
    await tx
      .insert(settings)
      .values({ key: LEAD_SETTINGS, value: LeadSettingsSchema.parse({}) })
      .onConflictDoNothing({ target: settings.key });
    const [row] = await tx
      .select({ value: settings.value })
      .from(settings)
      .where(eq(settings.key, LEAD_SETTINGS))
      .for("update");
    const stored = LeadSettingsSchema.safeParse(row?.value);
    const merged = LeadSettingsSchema.parse({
      ...(stored.success ? stored.data : {}),
      ...definedOnly(patch),
    });
    await write(tx, LEAD_SETTINGS, merged);
    touch(tx, { kind: "settings" });
    return merged;
  });
}

function definedOnly<T extends object>(patch: T): Partial<T> {
  return Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) as Partial<T>;
}
