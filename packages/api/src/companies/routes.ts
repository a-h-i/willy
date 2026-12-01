import { createRoute, z } from "@hono/zod-openapi";
import {
  CompanyDetailSchema,
  CompanyListSchema,
  type CompanyRow,
  type EnrichStep,
  EnrichStepSchema,
  SignalSchema,
  SignalTypeSchema,
} from "@willy/shared";
import { and, desc, eq, type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { companies, companyPages, companySources, signals, sources } from "../db/schema";
import { startEnrichment } from "../enrich/chain";
import { ErrorSchema, invalidRequestResponse, newRouter } from "../http";

const STEP_ORDER = EnrichStepSchema.options;

const ParamsSchema = z.object({ id: z.uuid() });
const ListQuerySchema = z.object({
  source: z.uuid().optional(),
  signalType: SignalTypeSchema.optional(),
  q: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.string().trim().optional(),
  ),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().optional(),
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

function encodeCursor(lastSeenAt: Date, id: string): string {
  return Buffer.from(`${lastSeenAt.toISOString()}|${id}`).toString("base64url");
}

function decodeCursor(cursor: string): { at: Date; id: string } | null {
  const [at, id] = Buffer.from(cursor, "base64url").toString().split("|");
  if (!id || !z.iso.datetime().safeParse(at).success || !z.uuid().safeParse(id).success) {
    return null;
  }
  return { at: new Date(at ?? ""), id };
}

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
        const decoded = decodeCursor(cursor);
        if (!decoded) {
          return c.json(
            {
              error: "invalid_request" as const,
              issues: [{ path: ["cursor"], message: "bad cursor" }],
            },
            400,
          );
        }
        filters.push(
          sql`(${seenAtMs}, ${companies.id}) < (${decoded.at.toISOString()}::timestamptz, ${decoded.id}::uuid)`,
        );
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
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      const items: CompanyRow[] = page.map((r) => ({
        id: r.id,
        domain: r.domain,
        name: r.name,
        sources: r.sources,
        signalCount: r.signalCount,
        lastEnrichedAt: r.lastEnrichedAt?.toISOString() ?? null,
      }));
      const nextCursor =
        rows.length > limit && last ? encodeCursor(last.lastSeenAt, last.id) : null;
      return c.json({ items, nextCursor }, 200);
    })

    .openapi(detailRoute, async (c) => {
      const { id } = c.req.valid("param");
      const [company] = await db.select().from(companies).where(eq(companies.id, id));
      if (!company) return c.json({ error: "not_found" }, 404);
      const [links, signalRows, pages] = await Promise.all([
        db
          .select({
            name: sources.name,
            sourceUrl: companySources.sourceUrl,
            facts: companySources.facts,
          })
          .from(companySources)
          .innerJoin(sources, eq(sources.id, companySources.sourceId))
          .where(eq(companySources.companyId, id))
          .orderBy(sources.name),
        db
          .select()
          .from(signals)
          .where(eq(signals.companyId, id))
          .orderBy(signals.observedAt, signals.id),
        db
          .select({
            url: companyPages.url,
            kind: companyPages.kind,
            fetchedAt: companyPages.fetchedAt,
            chars: sql<number>`char_length(${companyPages.text})`,
          })
          .from(companyPages)
          .where(eq(companyPages.companyId, id))
          .orderBy(companyPages.url),
      ]);
      const byStep = new Map<EnrichStep, z.infer<typeof SignalSchema>[]>();
      for (const row of signalRows) {
        const signal = SignalSchema.parse({
          type: row.type,
          step: row.step,
          url: row.url,
          observedAt: row.observedAt.toISOString(),
          strength: row.strength,
          value: row.value,
        });
        byStep.set(row.step, [...(byStep.get(row.step) ?? []), signal]);
      }
      return c.json(
        {
          id: company.id,
          domain: company.domain,
          name: company.name,
          firstSeenAt: company.firstSeenAt.toISOString(),
          lastSeenAt: company.lastSeenAt.toISOString(),
          lastEnrichedAt: company.lastEnrichedAt?.toISOString() ?? null,
          sources: links,
          signals: STEP_ORDER.flatMap((step) => {
            const group = byStep.get(step);
            return group ? [{ step, signals: group }] : [];
          }),
          pages: pages.map((p) => ({ ...p, fetchedAt: p.fetchedAt.toISOString() })),
        },
        200,
      );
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
