import { LIVE, LIVE_SCHEMAS, type LiveKind } from "@willy/shared";
import { type Logger, silentLogger } from "@willy/shared/log";
import type { Db } from "../../db/client";
import { logItemsByIds } from "../../entries/read";
import { listIssues } from "../../issues/routes";
import { queueView } from "../../jobs/queue-view";
import { LeadNotFoundError } from "../../leads/errors";
import { leadCards } from "../../leads/lists";
import { getLead } from "../../leads/read";
import { listSources } from "../../sources/repo";
import { listWorkers } from "../../workers/tokens";
import { databaseNow } from "../as-of";

const MAX_BODY_BYTES = 524_288;
const PAGE_LIMIT = 50;

type Read = { data: unknown } | { deleted: true };

interface Target {
  kind: LiveKind;
  subject: string;
  read(db: Db, now: Date, itemIds: string[]): Promise<Read>;
}

const issuesOf = (state: "open" | "resolved"): Target => ({
  kind: "issues",
  subject: LIVE.issues(state),
  read: async (db) => ({ data: await listIssues(db, { state, limit: PAGE_LIMIT }) }),
});

const SYSTEM: Record<string, Target> = {
  leads: {
    kind: "leads",
    subject: LIVE.leads,
    async read(db, now, ids) {
      const cards = await leadCards(db, ids, now);
      const have = new Set(cards.map((card) => card.companyId));
      return { data: { cards, removed: ids.filter((id) => !have.has(id)) } };
    },
  },
  leadLists: { kind: "leads", subject: LIVE.leads, read: async () => ({ data: null }) },
  workers: {
    kind: "workers",
    subject: LIVE.workers,
    read: async (db, now) => ({ data: await listWorkers(db, now) }),
  },
  queue: {
    kind: "queue",
    subject: LIVE.queue,
    read: async (db, now) => ({ data: await queueView(db, now) }),
  },
  "issues.open": issuesOf("open"),
  "issues.resolved": issuesOf("resolved"),
  sources: {
    kind: "sources",
    subject: LIVE.sources,
    read: async (db) => ({ data: await listSources(db) }),
  },
  settings: { kind: "settings", subject: LIVE.settings, read: async () => ({ data: null }) },
  pipelines: { kind: "pipelines", subject: LIVE.pipelines, read: async () => ({ data: null }) },
};

function targetOf(subject: string): Target | undefined {
  const [kind, companyId] = subject.split(".");
  if (kind === "lead" && companyId) {
    return {
      kind: "lead",
      subject: LIVE.lead(companyId),
      async read(db, now) {
        const lead = await getLead(db, companyId, now);
        return lead ? { data: lead } : { deleted: true };
      },
    };
  }
  if (kind === "leadLog" && companyId) {
    return {
      kind: "leadLog",
      subject: LIVE.leadLog(companyId),
      async read(db, _now, ids) {
        try {
          const { items, entryCount } = await logItemsByIds(db, companyId, ids);
          const have = new Set(
            items.map((item) => (item.kind === "entry" ? item.entry.id : item.transition.id)),
          );
          return { data: { items, removed: ids.filter((id) => !have.has(id)), entryCount } };
        } catch (err) {
          if (err instanceof LeadNotFoundError) return { deleted: true };
          throw err;
        }
      },
    };
  }
  return SYSTEM[subject];
}

/** Reads the object a queued request names with its route's read function and returns the NATS messages to publish. */
export async function buildPayload(
  db: Db,
  entry: { subject: string; itemIds: string[] },
  opts: { logger?: Logger; now?: () => Date } = {},
): Promise<{ subject: string; body: string }[]> {
  const logger = opts.logger ?? silentLogger;
  const target = targetOf(entry.subject);
  if (!target) {
    logger.warn({ subject: entry.subject }, "refresh request for an unknown subject");
    return [];
  }
  const asOf = await databaseNow(db);
  const message = (envelope: { data: unknown; deleted?: true }) => ({
    subject: target.subject,
    body: JSON.stringify({ asOf, ...envelope }),
  });
  try {
    const read = await target.read(db, (opts.now ?? (() => new Date()))(), entry.itemIds);
    if ("deleted" in read) return [message({ data: null, deleted: true })];
    if (read.data === null) return [message({ data: null })];
    const parsed = LIVE_SCHEMAS[target.kind].safeParse(read.data);
    if (!parsed.success) {
      logger.error({ err: parsed.error, subject: target.subject }, "live payload does not parse");
      return [message({ data: null })];
    }
    const built = message({ data: parsed.data });
    if (Buffer.byteLength(built.body) > MAX_BODY_BYTES) {
      logger.debug({ subject: target.subject }, "live payload over the size cap");
      return [message({ data: null })];
    }
    return [built];
  } catch (err) {
    logger.error({ err, subject: target.subject }, "live payload build failed");
    return [message({ data: null })];
  }
}
