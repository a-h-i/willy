import type { McpTokenCreated, McpTokenView } from "@willy/shared";
import { and, desc, eq, isNull, lt, or } from "drizzle-orm";
import type { Db } from "../db/client";
import { users, userTokens } from "../db/schema";
import type { DbOrTx } from "../jobs/queue";

export const MCP_TOKEN_PREFIX = "willy_mcp_";

/** How long a token's last use stays fresh before the next use writes it again. */
const LAST_USED_EVERY_MS = 60_000;

/** The user an MCP token acts as, with the token's name as `via`. */
export interface McpActor {
  userId: string;
  via: string;
  userName: string;
  tokenId: string;
}

const hashToken = (token: string) => new Bun.CryptoHasher("sha256").update(token).digest("hex");

const viewColumns = {
  id: userTokens.id,
  name: userTokens.name,
  createdAt: userTokens.createdAt,
  lastUsedAt: userTokens.lastUsedAt,
};

const toView = (row: {
  id: string;
  name: string;
  createdAt: Date;
  lastUsedAt: Date | null;
}): McpTokenView => ({
  id: row.id,
  name: row.name,
  createdAt: row.createdAt.toISOString(),
  lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
});

/** Creates a token for the user and returns it with its secret; only the secret's SHA-256 is stored. */
export async function createMcpToken(
  db: Db,
  userId: string,
  name: string,
  now: Date,
): Promise<McpTokenCreated | "name_taken"> {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const token = MCP_TOKEN_PREFIX + Buffer.from(bytes).toString("base64url");
  const [row] = await db
    .insert(userTokens)
    .values({ userId, name, tokenHash: hashToken(token), createdAt: now })
    .onConflictDoNothing({
      target: [userTokens.userId, userTokens.name],
      where: isNull(userTokens.revokedAt),
    })
    .returning(viewColumns);
  if (!row) return "name_taken";
  return { ...toView(row), token };
}

/** The user's unrevoked tokens, newest first. */
export async function listMcpTokens(db: DbOrTx, userId: string): Promise<McpTokenView[]> {
  const rows = await db
    .select(viewColumns)
    .from(userTokens)
    .where(and(eq(userTokens.userId, userId), isNull(userTokens.revokedAt)))
    .orderBy(desc(userTokens.createdAt), desc(userTokens.id));
  return rows.map(toView);
}

/** Revokes one of the user's own tokens; one already revoked is `unchanged`. */
export async function revokeMcpToken(
  db: DbOrTx,
  userId: string,
  id: string,
  now: Date,
): Promise<"revoked" | "unchanged" | "not_found"> {
  const own = and(eq(userTokens.id, id), eq(userTokens.userId, userId));
  const rows = await db
    .update(userTokens)
    .set({ revokedAt: now })
    .where(and(own, isNull(userTokens.revokedAt)))
    .returning({ id: userTokens.id });
  if (rows.length > 0) return "revoked";
  const [existing] = await db.select({ id: userTokens.id }).from(userTokens).where(own);
  return existing ? "unchanged" : "not_found";
}

/** Revokes every unrevoked token of the user. */
export async function revokeUserMcpTokens(tx: DbOrTx, userId: string, now: Date): Promise<void> {
  await tx
    .update(userTokens)
    .set({ revokedAt: now })
    .where(and(eq(userTokens.userId, userId), isNull(userTokens.revokedAt)));
}

/** The actor of an unrevoked token whose user is enabled, or null; stamps its last use at most once a minute. */
export async function authenticateMcpToken(
  db: Db,
  token: string,
  now: Date,
): Promise<McpActor | null> {
  const [row] = await db
    .select({
      tokenId: userTokens.id,
      via: userTokens.name,
      userId: users.id,
      userName: users.name,
    })
    .from(userTokens)
    .innerJoin(users, eq(users.id, userTokens.userId))
    .where(
      and(
        eq(userTokens.tokenHash, hashToken(token)),
        isNull(userTokens.revokedAt),
        isNull(users.disabledAt),
      ),
    );
  if (!row) return null;
  const stale = new Date(now.getTime() - LAST_USED_EVERY_MS);
  await db
    .update(userTokens)
    .set({ lastUsedAt: now })
    .where(
      and(
        eq(userTokens.id, row.tokenId),
        or(isNull(userTokens.lastUsedAt), lt(userTokens.lastUsedAt, stale)),
      ),
    );
  return { userId: row.userId, via: row.via, userName: row.userName, tokenId: row.tokenId };
}
