import { WHO_WE_ARE_MAX, WhoWeAreTextSchema, type WhoWeAreView } from "@willy/shared";
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { settings } from "../db/schema";
import type { DbOrTx } from "../jobs/queue";
import { touch } from "../live/touch";
import type { Actor, ChangedSince } from "./actor";

/** A refusal naming each invalid input by its path, as schema failures do. */
export type Invalid = {
  error: "invalid";
  issues: { path: (string | number)[]; message: string }[];
};

export type WhoWeAreWrite =
  | { ok: true; view: WhoWeAreView; unchanged: boolean }
  | ChangedSince
  | Invalid;

const KEY = "whoWeAre";

type Stored = {
  text: string;
  updatedAt: string;
  updatedBy: string | null;
  updatedVia: string | null;
};

/** The stored value with the name of the user who wrote it. */
const VIEW_COLUMNS = {
  value: sql<Stored>`${settings.value}`,
  byName: sql<
    string | null
  >`(SELECT name FROM users WHERE users.id::text = settings.value->>'updatedBy')`,
};

function toView({ value, byName }: { value: Stored; byName: string | null }): WhoWeAreView {
  return {
    text: value.text,
    updatedAt: new Date(value.updatedAt).toISOString(),
    updatedBy: value.updatedBy && byName !== null ? { id: value.updatedBy, name: byName } : null,
    updatedVia: value.updatedVia,
  };
}

export async function getWhoWeAre(db: DbOrTx): Promise<WhoWeAreView | null> {
  const [row] = await db.select(VIEW_COLUMNS).from(settings).where(eq(settings.key, KEY));
  return row ? toView(row) : null;
}

/** Saves the text when the stored one is still at `basedOn` (null for the first write); the same text again is unchanged, a moved stamp is changed_since. */
export async function setWhoWeAre(
  db: Db,
  text: string,
  basedOn: string | null,
  actor: Actor,
  now: Date,
): Promise<WhoWeAreWrite> {
  if (!WhoWeAreTextSchema.safeParse(text).success) {
    const message = `At most ${WHO_WE_ARE_MAX} characters`;
    return { error: "invalid", issues: [{ path: ["text"], message }] };
  }
  const value: Stored = {
    text,
    updatedAt: now.toISOString(),
    updatedBy: actor.userId,
    updatedVia: actor.via,
  };
  const [written] =
    basedOn === null
      ? await db
          .insert(settings)
          .values({ key: KEY, value })
          .onConflictDoNothing({ target: settings.key })
          .returning(VIEW_COLUMNS)
      : await db
          .update(settings)
          .set({ value })
          .where(
            and(
              eq(settings.key, KEY),
              sql`(${settings.value}->>'updatedAt')::timestamptz = ${new Date(basedOn).toISOString()}::timestamptz`,
              sql`${settings.value}->>'text' IS DISTINCT FROM ${text}`,
            ),
          )
          .returning(VIEW_COLUMNS);
  if (written) {
    touch(db, { kind: "settings" });
    return { ok: true, view: toView(written), unchanged: false };
  }
  const current = await getWhoWeAre(db);
  if (!current) return setWhoWeAre(db, text, null, actor, now);
  if (current.text === text) return { ok: true, view: current, unchanged: true };
  const { updatedBy: by, updatedAt: at, updatedVia: via } = current;
  return { error: "changed_since", by, at, via };
}
