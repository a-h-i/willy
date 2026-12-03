import { createRoute, z } from "@hono/zod-openapi";
import { type IssuePage, IssuePageSchema } from "@willy/shared";
import { and, count, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { issues } from "../db/schema";
import { ErrorSchema, invalidRequestResponse, newRouter } from "../http";
import { asOfHeader } from "../live/as-of";
import { touch } from "../live/touch";
import { cursorDatetime, decodeCursor, PageQuerySchema, takePage } from "../pagination";

const IssueStateSchema = z.enum(["open", "resolved"]);
type IssueState = z.infer<typeof IssueStateSchema>;
const IssueCursorShape = z.tuple([cursorDatetime, z.uuid()]);

/** Issues in one state, most recently seen first, with the number of open issues. */
export async function listIssues(
  db: Db,
  q: { state: IssueState; cursor?: string; limit: number },
): Promise<IssuePage> {
  const kind = `issues.${q.state}`;
  const after = q.cursor
    ? (() => {
        const [at, id] = decodeCursor(kind, q.cursor, IssueCursorShape);
        return sql`(${issues.lastSeenAt}, ${issues.id}) < (${at}::timestamptz, ${id}::uuid)`;
      })()
    : undefined;
  const rows = await db
    .select()
    .from(issues)
    .where(
      and(q.state === "open" ? isNull(issues.resolvedAt) : isNotNull(issues.resolvedAt), after),
    )
    .orderBy(desc(issues.lastSeenAt), desc(issues.id))
    .limit(q.limit + 1);
  const [open] = await db.select({ n: count() }).from(issues).where(isNull(issues.resolvedAt));
  const { items, nextCursor } = takePage(rows, q.limit, kind, (r) => [
    r.lastSeenAt.toISOString(),
    r.id,
  ]);
  return {
    items: items.map((r) => ({
      id: r.id,
      level: r.level,
      source: r.source,
      kind: r.kind,
      title: r.title,
      lastMessage: r.lastMessage,
      detail: r.detail,
      count: r.count,
      firstSeenAt: r.firstSeenAt.toISOString(),
      lastSeenAt: r.lastSeenAt.toISOString(),
      resolvedAt: r.resolvedAt?.toISOString() ?? null,
    })),
    nextCursor,
    openCount: open?.n ?? 0,
  };
}

/** Marks an issue resolved at `now`, keeping an earlier resolution; false when there is no such issue. */
export async function resolveIssue(db: Db, id: string, now: Date): Promise<boolean> {
  const rows = await db
    .update(issues)
    .set({ resolvedAt: sql`coalesce(${issues.resolvedAt}, ${now.toISOString()}::timestamptz)` })
    .where(eq(issues.id, id))
    .returning({ id: issues.id });
  if (rows.length === 0) return false;
  touch(db, { kind: "issues" });
  return true;
}

const listRoute = createRoute({
  method: "get",
  path: "/issues",
  request: { query: PageQuerySchema.extend({ state: IssueStateSchema.default("open") }) },
  responses: {
    200: {
      description: "Issues, most recently seen first",
      content: { "application/json": { schema: IssuePageSchema } },
    },
    400: invalidRequestResponse,
  },
});

const resolveRoute = createRoute({
  method: "post",
  path: "/issues/{id}/resolve",
  request: { params: z.object({ id: z.uuid() }) },
  responses: {
    204: { description: "Issue resolved" },
    400: invalidRequestResponse,
    404: {
      description: "No such issue",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

/** Dashboard routes listing and resolving issues. */
export function issueRoutes(db: Db, now: () => Date = () => new Date()) {
  const router = newRouter();
  router.use("/issues", asOfHeader(db));
  return router
    .openapi(listRoute, async (c) => c.json(await listIssues(db, c.req.valid("query")), 200))
    .openapi(resolveRoute, async (c) => {
      const resolved = await resolveIssue(db, c.req.valid("param").id, now());
      return resolved ? c.body(null, 204) : c.json({ error: "not_found" }, 404);
    });
}
