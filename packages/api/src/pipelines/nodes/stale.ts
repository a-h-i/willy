import type { LeadStatus } from "@willy/shared";
import { FindingKindSchema } from "@willy/shared/engine";
import { and, asc, eq, inArray, max, sql } from "drizzle-orm";
import { z } from "zod";
import { evidence, leads } from "../../db/schema";
import { registerNodeType } from "../../engine";

const OPEN: LeadStatus[] = ["new", "ready", "contacted", "replied", "talking"];
const DAY_MS = 86_400_000;

registerNodeType(
  {
    type: "stale",
    label: "Stale findings",
    configSchema: z.object({
      kind: FindingKindSchema,
      olderThanDays: z.number().int().min(1).max(3650),
      limit: z.number().int().min(1).max(500),
    }),
    inPorts: ["in"],
    outPorts: () => ["out"],
    execution: "inline",
  },
  async ({ tx, now, node: { config } }) => {
    const newest = max(evidence.seenAt);
    const cutoff = new Date(now.getTime() - config.olderThanDays * DAY_MS);
    const rows = await tx
      .select({ id: evidence.entityId })
      .from(evidence)
      .innerJoin(leads, eq(leads.companyId, evidence.entityId))
      .where(
        and(
          eq(evidence.entityType, "company"),
          eq(evidence.kind, config.kind),
          eq(evidence.flagged, false),
          inArray(leads.status, OPEN),
        ),
      )
      .groupBy(evidence.entityId)
      .having(sql`${newest} < ${cutoff.toISOString()}::timestamptz`)
      .orderBy(asc(newest), asc(evidence.entityId))
      .limit(config.limit);
    return { ports: ["out"], emit: rows.map(({ id }) => ({ type: "company" as const, id })) };
  },
  { emits: true },
);
