import { createRoute, z } from "@hono/zod-openapi";
import {
  CompanyDetailSchema,
  CompanyListSchema,
  type CompanyRow,
  SignalTypeSchema,
} from "@willy/shared";
import { and, desc, eq, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { companies, companySources, signals, sources } from "../db/schema";
import { startEnrichment } from "../enrich/chain";
import { ErrorSchema, invalidRequestResponse, newRouter } from "../http";
import { cursorDatetime, decodeCursor, PageQuerySchema, takePage } from "../pagination";
import { companyDetail } from "./detail";

const ParamsSchema = z.object({ id: z.uuid() });
const ListQuerySchema = PageQuerySchema.extend({
  source: z.uuid().optional(),
  signalType: SignalTypeSchema.optional(),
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

const detailRoute = createRoute({
  method: "get",
  path: "/companies/{id}",
  request: { params: ParamsSchema },
  responses: {
    200: json("Company with sources, signals and pages", CompanyDetailSchema),
    400: invalidRequestResponse,
    404: json("Company not found", ErrorSchema),
  },
});

const enrichRoute = createRoute({
  method: "post",
  path: "/companies/{id}/enrich",
  request: { params: ParamsSchema },
  responses: {
    202: json("Enrichment queued", z.object({ queued: z.literal(true) })),
    400: invalidRequestResponse,
    404: json("Company not found", ErrorSchema),
  },
});

const companyId = sql.raw('"companies"."id"');
const seenAtMs = sql`date_trunc('milliseconds', ${companies.lastSeenAt})`;

const COMPANIES_CURSOR = "companies";
const CursorShape = z.tuple([cursorDatetime, z.uuid()]);

const escapeLike = (value: string) => value.replace(/[\\%_]/g, (ch) => `\\${ch}`);

/** Dashboard routes for discovered companies and their enrichment. */
export function companyRoutes(db: Db, now: () => Date = () => new Date()) {
  return newRouter()

    .openapi(listRoute, async (c) => {
      const { source, signalType, q, limit, cursor } = c.req.valid("query");
      const filters: SQL[] = [];
      if (source) {
        filters.push(
          sql`EXISTS (SELECT 1 FROM ${companySources} cs WHERE cs.company_id = ${companyId} AND cs.source_id = ${source})`,
        );
      }
      if (signalType) {
        filters.push(
          sql`EXISTS (SELECT 1 FROM ${signals} s WHERE s.company_id = ${companyId} AND s.type = ${signalType})`,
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
          lastEnrichedAt: companies.lastEnrichedAt,
          sources: sql<
            string[]
          >`COALESCE((SELECT array_agg(s.name ORDER BY s.name) FROM ${companySources} cs JOIN ${sources} s ON s.id = cs.source_id WHERE cs.company_id = ${companyId}), '{}')`,
          signalCount: sql<number>`(SELECT count(*)::int FROM ${signals} sg WHERE sg.company_id = ${companyId})`,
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
        signalCount: r.signalCount,
        lastEnrichedAt: r.lastEnrichedAt?.toISOString() ?? null,
      }));
      return c.json({ items, nextCursor: page.nextCursor }, 200);
    })

    .openapi(detailRoute, async (c) => {
      const { id } = c.req.valid("param");
      const detail = await companyDetail(db, id);
      return detail ? c.json(detail, 200) : c.json({ error: "not_found" }, 404);
    })

    .openapi(enrichRoute, async (c) => {
      const { id } = c.req.valid("param");
      const found = await db.transaction(async (tx) => {
        const [company] = await tx
          .select({ id: companies.id, domain: companies.domain, name: companies.name })
          .from(companies)
          .where(eq(companies.id, id));
        if (!company) return false;
        await startEnrichment(tx, company, now());
        return true;
      });
      return found ? c.json({ queued: true as const }, 202) : c.json({ error: "not_found" }, 404);
    });
}
