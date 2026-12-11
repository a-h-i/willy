import { createRoute, z } from "@hono/zod-openapi";
import { CompanyListSchema, type CompanyRow } from "@willy/shared";
import { EntityFactsSchema, FactFindingSchema } from "@willy/shared/engine";
import { and, desc, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { companies, companySources, sources } from "../db/schema";
import { ErrorSchema, invalidRequestResponse, newRouter } from "../http";
import { cursorDatetime, decodeCursor, PageQuerySchema, takePage } from "../pagination";
import { companyFacts } from "./current-facts";

const ListQuerySchema = PageQuerySchema.extend({
  source: z.uuid().optional(),
  q: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.string().trim().optional(),
  ),
});
const json = <T extends z.ZodType>(description: string, schema: T) => ({
  description,
  content: { "application/json": { schema } },
});

const listRoute = createRoute({
  method: "get",
  path: "/companies",
  request: { query: ListQuerySchema },
  responses: {
    200: json("Companies, most recently seen first", CompanyListSchema),
    400: invalidRequestResponse,
  },
});

const FactFindingView = FactFindingSchema.extend({ value: z.unknown() });
const factsRoute = createRoute({
  method: "get",
  path: "/entities/company/{id}/facts",
  request: { params: z.object({ id: z.uuid() }) },
  responses: {
    200: json(
      "What is held about the company, per kind a fit reads",
      EntityFactsSchema.extend({
        facts: z.array(
          z.object({
            kind: z.string(),
            combined: z.boolean(),
            current: FactFindingView.nullable(),
            flagged: z.array(FactFindingView),
          }),
        ),
      }),
    ),
    400: invalidRequestResponse,
    404: json("Not found", ErrorSchema),
  },
});

const companyId = sql.raw('"companies"."id"');
const seenAtMs = sql`date_trunc('milliseconds', ${companies.lastSeenAt})`;

const COMPANIES_CURSOR = "companies";
const CursorShape = z.tuple([cursorDatetime, z.uuid()]);

const escapeLike = (value: string) => value.replace(/[\\%_]/g, (ch) => `\\${ch}`);

/** Dashboard routes for discovered companies. */
export function companyRoutes(db: Db) {
  return newRouter()
    .openapi(factsRoute, async (c) => {
      const facts = await companyFacts(db, c.req.valid("param").id);
      return facts ? c.json(facts, 200) : c.json({ error: "not_found" as const }, 404);
    })
    .openapi(listRoute, async (c) => {
      const { source, q, limit, cursor } = c.req.valid("query");
      const filters: SQL[] = [];
      if (source) {
        filters.push(
          sql`EXISTS (SELECT 1 FROM ${companySources} cs WHERE cs.company_id = ${companyId} AND cs.source_id = ${source})`,
        );
      }
      if (q) {
        const pattern = `%${escapeLike(q)}%`;
        filters.push(
          sql`(${companies.domain} ILIKE ${pattern} ESCAPE '\\' OR ${companies.name} ILIKE ${pattern} ESCAPE '\\')`,
        );
      }
      if (cursor) {
        const [at, id] = decodeCursor(COMPANIES_CURSOR, cursor, CursorShape);
        filters.push(sql`(${seenAtMs}, ${companies.id}) < (${at}::timestamptz, ${id}::uuid)`);
      }
      const rows = await db
        .select({
          id: companies.id,
          domain: companies.domain,
          name: companies.name,
          lastSeenAt: companies.lastSeenAt,
          sources: sql<
            string[]
          >`COALESCE((SELECT array_agg(s.name ORDER BY s.name) FROM ${companySources} cs JOIN ${sources} s ON s.id = cs.source_id WHERE cs.company_id = ${companyId}), '{}')`,
        })
        .from(companies)
        .where(and(...filters))
        .orderBy(desc(seenAtMs), desc(companies.id))
        .limit(limit + 1);
      const page = takePage(rows, limit, COMPANIES_CURSOR, (r) => [
        r.lastSeenAt.toISOString(),
        r.id,
      ]);
      const items: CompanyRow[] = page.items.map((r) => ({
        id: r.id,
        domain: r.domain,
        name: r.name,
        sources: r.sources,
      }));
      return c.json({ items, nextCursor: page.nextCursor }, 200);
    });
}
