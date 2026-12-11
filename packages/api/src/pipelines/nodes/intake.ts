import type { LeadStatus } from "@willy/shared";
import { FindingKindSchema } from "@willy/shared/engine";
import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { companies, evidence, leads, pipelineSubscriptions, runs } from "../../db/schema";
import { type NodeContext, registerNodeType } from "../../engine";
import { celContext, checkCondition, evaluateCondition } from "../../engine/cel";
import { currentView } from "../../engine/view";

const OPEN: LeadStatus[] = ["new", "ready", "contacted", "replied", "talking"];
const DAY_MS = 86_400_000;
const PAGE = 100;
const SCAN_CAP = 1000;

const Days = z.number().int().min(1).max(3650);
const Window = z.object({ withinDays: Days.optional(), olderThanDays: Days.optional() });

const ConfigSchema = z
  .object({
    finding: z.object({ kind: FindingKindSchema, ...Window.shape }).optional(),
    changedSinceEmitted: FindingKindSchema.optional(),
    notEmittedWithinDays: Days.optional(),
    created: Window.optional(),
    modified: Window.optional(),
    condition: z.string().min(1).max(2000).optional(),
    limit: z.number().int().min(1).max(200),
  })
  .superRefine(({ condition }, ctx) => {
    if (condition === undefined) return;
    const checked = checkCondition(condition);
    if (!checked.ok)
      ctx.addIssue({ code: "custom", path: ["condition"], message: checked.message });
  });
type Config = z.infer<typeof ConfigSchema>;

/** A company the SQL filters let through. */
interface Candidate {
  id: string;
  domain: string;
  name: string;
}

const ago = (now: Date, days: number) => new Date(now.getTime() - days * DAY_MS).toISOString();

/** When the company's newest unflagged evidence was stored; null without any. */
const modifiedAt = () => sql`(SELECT max(${evidence.createdAt}) FROM ${evidence}
  WHERE ${evidence.entityType} = 'company' AND ${evidence.entityId} = ${companies.id}
  AND NOT ${evidence.flagged})`;

/** The SQL filters of an intake over `companies`, as conditions to AND. */
function filters(ctx: NodeContext<Config>): SQL[] {
  const { now, run, node } = ctx;
  const { config } = node;
  const newest = (kind: string) => sql`(SELECT max(${evidence.seenAt}) FROM ${evidence}
    WHERE ${evidence.entityType} = 'company' AND ${evidence.entityId} = ${companies.id}
    AND ${evidence.kind} = ${kind} AND NOT ${evidence.flagged})`;
  const lastEmitted = sql`(SELECT max(${runs.createdAt}) FROM ${runs}
    WHERE ${runs.entityType} = 'company' AND ${runs.entityId} = ${companies.id}
    AND ${runs.trigger}->>'kind' = 'subscribe'
    AND ${runs.trigger}->'from'->>'pipelineId' = ${run.pipelineId}
    AND ${runs.trigger}->'from'->>'nodeId' = ${node.id})`;
  const bounds = (value: SQL, window: z.infer<typeof Window> | undefined): SQL[] => [
    ...(window?.withinDays === undefined
      ? []
      : [sql`${value} >= ${ago(now, window.withinDays)}::timestamptz`]),
    ...(window?.olderThanDays === undefined
      ? []
      : [sql`${value} < ${ago(now, window.olderThanDays)}::timestamptz`]),
  ];
  return [
    sql`EXISTS (SELECT 1 FROM ${leads} WHERE ${leads.companyId} = ${companies.id}
      AND ${leads.status} IN (${sql.join(
        OPEN.map((s) => sql`${s}`),
        sql`, `,
      )}))`,
    sql`NOT EXISTS (SELECT 1 FROM ${runs}
      JOIN ${pipelineSubscriptions} ON ${pipelineSubscriptions.pipelineId} = ${runs.pipelineId}
      WHERE ${pipelineSubscriptions.fromPipelineId} = ${run.pipelineId}
      AND ${pipelineSubscriptions.fromNodeId} = ${node.id}
      AND ${runs.state} = 'running' AND ${runs.entityType} = 'company'
      AND ${runs.entityId} = ${companies.id})`,
    ...(config.finding
      ? [
          sql`${newest(config.finding.kind)} IS NOT NULL`,
          ...bounds(newest(config.finding.kind), config.finding),
        ]
      : []),
    ...(config.changedSinceEmitted
      ? [
          sql`${newest(config.changedSinceEmitted)} IS NOT NULL`,
          sql`(${lastEmitted} IS NULL OR ${newest(config.changedSinceEmitted)} > ${lastEmitted})`,
        ]
      : []),
    ...(config.notEmittedWithinDays === undefined
      ? []
      : [
          sql`(${lastEmitted} IS NULL OR ${lastEmitted} < ${ago(now, config.notEmittedWithinDays)}::timestamptz)`,
        ]),
    ...bounds(sql`${companies.firstSeenAt}`, config.created),
    ...bounds(modifiedAt(), config.modified),
  ];
}

/** One page of the candidates, least recently modified first, companies without evidence before any. */
function page(ctx: NodeContext<Config>, offset: number, size: number): Promise<Candidate[]> {
  return ctx.tx
    .select({ id: companies.id, domain: companies.domain, name: companies.name })
    .from(companies)
    .where(sql.join(filters(ctx), sql` AND `))
    .orderBy(sql`${modifiedAt()} ASC NULLS FIRST`, companies.id)
    .limit(size)
    .offset(offset);
}

registerNodeType(
  {
    type: "intake",
    label: "Intake",
    configSchema: ConfigSchema,
    inPorts: ["in"],
    outPorts: () => ["out"],
    execution: "inline",
  },
  async (ctx) => {
    const { limit, condition } = ctx.node.config;
    const emit: Candidate[] = [];
    let scanned = 0;
    let capped = false;
    if (condition === undefined) {
      emit.push(...(await page(ctx, 0, limit)));
      scanned = emit.length;
    } else {
      while (emit.length < limit) {
        const rows = await page(ctx, scanned, Math.min(PAGE, SCAN_CAP - scanned));
        for (const row of rows) {
          scanned += 1;
          const ref = { type: "company" as const, id: row.id };
          const context = await celContext({
            ...ctx,
            entity: ref,
            identity: async () => ({ domain: row.domain, name: row.name }),
            view: () => currentView(ctx.tx, ref),
            results: async () => ({}),
          });
          if (evaluateCondition(condition, context)) emit.push(row);
          if (emit.length >= limit) break;
        }
        if (rows.length < PAGE && scanned < SCAN_CAP) break;
        if (scanned >= SCAN_CAP) {
          capped = emit.length < limit;
          break;
        }
      }
    }
    if (capped) {
      ctx.logger.info(
        { runId: ctx.run.id, nodeId: ctx.node.id, scanned, matched: emit.length },
        "intake stopped at its scan cap",
      );
    }
    return {
      ports: ["out"],
      outcome: { matched: emit.length, scanned, capped },
      emit: emit.map(({ id }) => ({ type: "company" as const, id })),
    };
  },
  { emits: true },
);
