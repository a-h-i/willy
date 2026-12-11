import type { HttpTool, SavedHttpTool } from "@willy/shared/engine";
import { asc, eq } from "drizzle-orm";
import type { Db } from "../db/client";
import { httpTools } from "../db/schema";
import { touch } from "../live/touch";

type Row = typeof httpTools.$inferSelect;

const saved = ({ createdAt, updatedAt, ...row }: Row): SavedHttpTool => ({
  ...row,
  createdAt: createdAt.toISOString(),
  updatedAt: updatedAt.toISOString(),
});

const isUniqueViolation = (err: unknown) =>
  (err as { code?: string }).code === "23505" ||
  (err as { cause?: { code?: string } }).cause?.code === "23505";

/** Every HTTP tool, by name. */
export async function listHttpTools(db: Db): Promise<SavedHttpTool[]> {
  return (await db.select().from(httpTools).orderBy(asc(httpTools.name))).map(saved);
}

/** Stores a new HTTP tool, or says another has its name. */
export async function createHttpTool(
  db: Db,
  tool: HttpTool,
  now: Date,
): Promise<SavedHttpTool | "name_taken"> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .insert(httpTools)
      .values({ ...tool, createdAt: now, updatedAt: now })
      .onConflictDoNothing({ target: httpTools.name })
      .returning();
    if (!row) return "name_taken";
    touch(tx, { kind: "settings" });
    return saved(row);
  });
}

/** Replaces an HTTP tool's definition, or says it is unknown or another has its name. */
export async function updateHttpTool(
  db: Db,
  id: string,
  tool: HttpTool,
  now: Date,
): Promise<SavedHttpTool | "not_found" | "name_taken"> {
  try {
    return await db.transaction(async (tx) => {
      const [row] = await tx
        .update(httpTools)
        .set({ ...tool, updatedAt: now })
        .where(eq(httpTools.id, id))
        .returning();
      if (!row) return "not_found";
      touch(tx, { kind: "settings" });
      return saved(row);
    });
  } catch (err) {
    if (isUniqueViolation(err)) return "name_taken";
    throw err;
  }
}

/** Deletes an HTTP tool; false when it is unknown. */
export async function deleteHttpTool(db: Db, id: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .delete(httpTools)
      .where(eq(httpTools.id, id))
      .returning({ id: httpTools.id });
    if (row) touch(tx, { kind: "settings" });
    return row !== undefined;
  });
}
