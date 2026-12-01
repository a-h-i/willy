import { z } from "zod";

export const PageQuerySchema = z.object({
  cursor: z.string().min(1).max(600).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export type CursorKey = readonly (string | number | null)[];

/** An ISO date-time that is a real instant in years 1 to 9999, which Postgres accepts. */
export const cursorDatetime = z.iso.datetime().refine((value) => {
  const year = new Date(value).getUTCFullYear();
  return year >= 1 && year <= 9999;
});

export class BadCursorError extends Error {
  override name = "BadCursorError";
  constructor() {
    super("bad cursor");
  }
}

/** Encodes a list's last sort key as an opaque base64url token. */
export function encodeCursor(kind: string, key: CursorKey): string {
  return Buffer.from(JSON.stringify({ k: kind, v: key })).toString("base64url");
}

/** Decodes a token made for the same list and checks its key against `shape`. */
export function decodeCursor<S extends z.ZodType<CursorKey>>(
  kind: string,
  cursor: string,
  shape: S,
): z.infer<S> {
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(cursor, "base64url").toString());
  } catch {
    throw new BadCursorError();
  }
  const envelope = z.object({ k: z.literal(kind), v: z.unknown() }).safeParse(payload);
  const key = envelope.success ? shape.safeParse(envelope.data.v) : null;
  if (!key?.success) throw new BadCursorError();
  return key.data;
}

/** Cuts `limit + 1` fetched rows to a page and the cursor of its last row. */
export function takePage<R>(
  rows: R[],
  limit: number,
  kind: string,
  keyOf: (row: R) => CursorKey,
): { items: R[]; nextCursor: string | null } {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  const nextCursor = rows.length > limit && last ? encodeCursor(kind, keyOf(last)) : null;
  return { items, nextCursor };
}
