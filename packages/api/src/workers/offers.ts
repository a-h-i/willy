import { type OfferedCapability, offeredKind } from "@willy/shared";
import { type IdentifyRequest, toolCapability } from "@willy/shared/engine";
import { and, asc, eq, exists, notLike, or, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { capabilityOffers, httpTools, workerSessions, workers } from "../db/schema";
import type { Tx } from "../jobs/queue";
import { liveSession } from "./live";

/** Upserts the identify's tools and models into the offered capabilities, in capability order. */
export async function recordOffers(tx: Tx, identify: IdentifyRequest, now: Date): Promise<void> {
  const declarations = new Map(identify.tools.map((t) => [toolCapability(t.name), t]));
  const offers = identify.capabilities
    .filter((c) => c.startsWith("tool:") || c.startsWith("llm:"))
    .sort()
    .map((capability) => ({
      capability,
      tool: declarations.get(capability) ?? null,
      lastOfferedAt: now,
    }));
  if (offers.length === 0) return;
  await tx
    .insert(capabilityOffers)
    .values(offers)
    .onConflictDoUpdate({
      target: capabilityOffers.capability,
      set: { tool: sql`excluded.tool`, lastOfferedAt: sql`excluded.last_offered_at` },
    });
}

/** Every tool and model ever offered, but an HTTP tool no longer defined, with whether a live session offers it at `now`. */
export async function listOfferedCapabilities(db: Db, now: Date): Promise<OfferedCapability[]> {
  const rows = await db
    .select({
      capability: capabilityOffers.capability,
      tool: capabilityOffers.tool,
      lastOfferedAt: capabilityOffers.lastOfferedAt,
      live: sql<boolean>`${exists(
        db
          .select({ one: sql`1` })
          .from(workerSessions)
          .innerJoin(workers, eq(workers.id, workerSessions.workerId))
          .where(
            and(
              liveSession(now),
              sql`${capabilityOffers.capability} = ANY(${workerSessions.capabilities})`,
            ),
          ),
      )}`,
    })
    .from(capabilityOffers)
    .where(
      or(
        notLike(capabilityOffers.capability, "tool:http.%"),
        exists(
          db
            .select({ one: sql`1` })
            .from(httpTools)
            .where(sql`'tool:' || ${httpTools.name} = ${capabilityOffers.capability}`),
        ),
      ),
    )
    .orderBy(asc(capabilityOffers.capability));
  return rows.map((r) => ({
    capability: r.capability,
    kind: offeredKind(r.capability),
    tool: r.tool,
    live: r.live,
    lastOfferedAt: r.lastOfferedAt.toISOString(),
  }));
}
