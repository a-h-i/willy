import {
  type ContactRole,
  DRAFT_CHANNELS_MAX_BYTES,
  type DraftChannels,
  type DraftChannelsPatch,
  type DraftSave,
  DraftSaveSchema,
  type DraftVersions,
  type DraftView,
  draftChannelsBytes,
  emailWordCount,
} from "@willy/shared";
import { and, desc, eq, isNull, lt, type SQL } from "drizzle-orm";
import { z } from "zod";
import { lockCompany } from "../companies/lock";
import { suggest } from "../contacts/addressee";
import type { Db } from "../db/client";
import {
  companies,
  contacts,
  customerProfileServices,
  drafts,
  fits,
  services,
  users,
} from "../db/schema";
import type { DbOrTx, Tx } from "../jobs/queue";
import { touch } from "../live/touch";
import type { Actor } from "../offer/actor";
import { decodeCursor, takePage } from "../pagination";

type Issue = { path: (string | number)[]; message: string };

export type DraftSaveOutcome =
  | { ok: true; draft: DraftView; supersededId: string | null; unchanged: boolean }
  | { error: "not_found"; what: "lead" | "service" }
  | { error: "contact_not_of_lead" }
  | { error: "no_contact" }
  | { error: "contact_hidden"; contactId: string }
  | { error: "too_large"; bytes: number }
  | { error: "invalid"; issues: Issue[] };

type Refusal = Exclude<DraftSaveOutcome, { ok: true } | { error: "invalid" }>;
type Written = { id: string; supersededId: string | null; unchanged: boolean };

const EMPTY: DraftChannels = {
  email: { subject: "", body: "" },
  linkedinNote: "",
  linkedinFollowup: "",
};

/** The sent text, `""` for `null`, or the kept text when left out. */
const text = (sent: string | null | undefined, kept: string) =>
  sent === undefined ? kept : (sent ?? "");

/** The stored channels with the patch applied: left out is kept, `null` or `""` clears. */
function mergeChannels(stored: DraftChannels, patch: DraftChannelsPatch): DraftChannels {
  const sent = patch.email === null ? { subject: "", body: "" } : (patch.email ?? {});
  return {
    email: {
      subject: text(sent.subject, stored.email.subject),
      body: text(sent.body, stored.email.body),
    },
    linkedinNote: text(patch.linkedinNote, stored.linkedinNote),
    linkedinFollowup: text(patch.linkedinFollowup, stored.linkedinFollowup),
  };
}

const sameChannels = (a: DraftChannels, b: DraftChannels) =>
  a.email.subject === b.email.subject &&
  a.email.body === b.email.body &&
  a.linkedinNote === b.linkedinNote &&
  a.linkedinFollowup === b.linkedinFollowup;

/** The slot's proposed addressee, when the service passes for the lead and the role has a visible contact. */
async function proposedAddressee(
  tx: Tx,
  companyId: string,
  roleKind: ContactRole,
  serviceId: string,
  now: Date,
): Promise<string | undefined> {
  const suggestion = (await suggest(tx, [companyId], now)).get(companyId);
  return suggestion?.addressees.find((a) => a.roleKind === roleKind && a.serviceId === serviceId)
    ?.contactId;
}

/** Writes one version of the slot under the company lock, or answers the current one as unchanged. */
async function write(
  tx: Tx,
  companyId: string,
  save: DraftSave,
  actor: Actor,
  now: Date,
): Promise<Written | Refusal> {
  // Lock order: the company row, then the service (key share, the order a service delete cascades in), then its contacts, fits and drafts.
  if (!(await lockCompany(tx, companyId))) return { error: "not_found", what: "lead" };
  const [service] = await tx
    .select({ id: services.id })
    .from(services)
    .where(eq(services.slug, save.serviceSlug))
    .for("key share");
  if (!service) return { error: "not_found", what: "service" };
  if (save.contactId !== undefined) {
    const [given] = await tx
      .select({ companyId: contacts.companyId })
      .from(contacts)
      .where(eq(contacts.id, save.contactId));
    if (given?.companyId !== companyId) return { error: "contact_not_of_lead" };
  }
  const [stored] = await tx
    .select()
    .from(drafts)
    .where(
      and(
        eq(drafts.companyId, companyId),
        eq(drafts.roleKind, save.roleKind),
        eq(drafts.serviceId, service.id),
        isNull(drafts.supersededAt),
      ),
    );
  if (save.contactId === undefined && stored) {
    const [addressee] = await tx
      .select({ hiddenAt: contacts.hiddenAt })
      .from(contacts)
      .where(eq(contacts.id, stored.contactId));
    if (addressee?.hiddenAt) return { error: "contact_hidden", contactId: stored.contactId };
  }
  const contactId =
    save.contactId ??
    stored?.contactId ??
    (await proposedAddressee(tx, companyId, save.roleKind, service.id, now));
  if (contactId === undefined) return { error: "no_contact" };
  const channels = mergeChannels(stored?.channels ?? EMPTY, save.channels);
  const bytes = draftChannelsBytes(channels);
  if (bytes > DRAFT_CHANNELS_MAX_BYTES) return { error: "too_large", bytes };
  if (
    stored &&
    stored.contactId === contactId &&
    stored.authorId === actor.userId &&
    sameChannels(stored.channels, channels)
  ) {
    return { id: stored.id, supersededId: null, unchanged: true };
  }
  if (stored) {
    await tx.update(drafts).set({ supersededAt: now }).where(eq(drafts.id, stored.id));
  }
  const [[fit], linked] = await Promise.all([
    tx
      .select({ id: fits.id, seq: fits.seq })
      .from(fits)
      .where(
        and(
          eq(fits.companyId, companyId),
          eq(fits.serviceId, service.id),
          isNull(fits.supersededAt),
        ),
      ),
    tx
      .select({ id: customerProfileServices.profileId })
      .from(customerProfileServices)
      .where(eq(customerProfileServices.serviceId, service.id)),
  ]);
  const [created] = await tx
    .insert(drafts)
    .values({
      companyId,
      roleKind: save.roleKind,
      serviceId: service.id,
      contactId,
      channels,
      fitId: fit?.id ?? null,
      fitSeq: fit?.seq ?? null,
      profileIds: linked.map((p) => p.id),
      basedOnId: stored?.id ?? null,
      authorId: actor.userId,
      via: actor.via,
      model: save.model ?? null,
      createdAt: now,
    })
    .returning({ id: drafts.id });
  if (!created) throw new Error("draft insert returned no row");
  touch(tx, { kind: "lead", companyId });
  return { id: created.id, supersededId: stored?.id ?? null, unchanged: false };
}

/** Saves a version of the lead's draft slot (role × service) in one transaction: the addressee is the given contact, else the current version's, else the slot's proposed one; channels left out are kept; the same addressee, channels and author answer the current version unchanged. */
export async function saveDraft(
  db: Db,
  companyId: string,
  input: DraftSave,
  actor: Actor,
  now: Date,
): Promise<DraftSaveOutcome> {
  const parsed = DraftSaveSchema.safeParse(input);
  if (!parsed.success) {
    return {
      error: "invalid",
      issues: parsed.error.issues.map((i) => ({
        path: i.path.map((p) => (typeof p === "symbol" ? String(p) : p)),
        message: i.message,
      })),
    };
  }
  const written = await db.transaction((tx) => write(tx, companyId, parsed.data, actor, now));
  if ("error" in written) return written;
  const [draft] = await draftViews(db, eq(drafts.id, written.id), 1);
  if (!draft) throw new Error(`draft ${written.id} not found after save`);
  return { ok: true, draft, supersededId: written.supersededId, unchanged: written.unchanged };
}

/** The drafts matching `where` as views, newest first by seq, all of them without a limit. */
export async function draftViews(
  db: DbOrTx,
  where: SQL | undefined,
  limit?: number,
): Promise<DraftView[]> {
  return (await leadDraftViews(db, where, limit)).map((d) => d.view);
}

/** The drafts matching `where` as views with their lead's id, newest first by seq. */
export async function leadDraftViews(
  db: DbOrTx,
  where: SQL | undefined,
  limit?: number,
): Promise<{ companyId: string; view: DraftView }[]> {
  const query = db
    .select({
      draft: drafts,
      service: { slug: services.slug, name: services.name },
      contact: { id: contacts.id, name: contacts.name, roleKinds: contacts.roleKinds },
      author: { id: users.id, name: users.name },
      fit: { id: fits.id, score: fits.score, at: fits.createdAt },
    })
    .from(drafts)
    .innerJoin(services, eq(services.id, drafts.serviceId))
    .innerJoin(contacts, eq(contacts.id, drafts.contactId))
    .innerJoin(users, eq(users.id, drafts.authorId))
    .leftJoin(fits, eq(fits.id, drafts.fitId))
    .where(where)
    .orderBy(desc(drafts.seq))
    .$dynamic();
  const rows = await (limit === undefined ? query : query.limit(limit));
  return rows.map(({ draft, service, contact, author, fit }) => ({
    companyId: draft.companyId,
    view: {
      id: draft.id,
      seq: draft.seq,
      service,
      roleKind: draft.roleKind,
      contact,
      channels: draft.channels,
      emailWords: emailWordCount(draft.channels.email.body),
      author,
      via: draft.via,
      model: draft.model,
      fit: fit ? { id: fit.id, score: fit.score, at: fit.at.toISOString() } : null,
      createdAt: draft.createdAt.toISOString(),
      supersededAt: draft.supersededAt?.toISOString() ?? null,
      basedOnId: draft.basedOnId,
    },
  }));
}

const VersionCursorShape = z.tuple([z.number().int()]);

/** One page of a slot's versions, newest first by seq, or not_found naming the unknown lead or service; a cursor made for another slot is a bad cursor. */
export async function draftVersions(
  db: DbOrTx,
  companyId: string,
  serviceSlug: string,
  roleKind: ContactRole,
  cursor: string | undefined,
  limit: number,
): Promise<DraftVersions | { error: "not_found"; what: "lead" | "service" }> {
  const kind = `draft_versions:${companyId}:${serviceSlug}:${roleKind}`;
  const before = cursor ? decodeCursor(kind, cursor, VersionCursorShape)[0] : undefined;
  const [[company], [service]] = await Promise.all([
    db.select({ id: companies.id }).from(companies).where(eq(companies.id, companyId)),
    db.select({ id: services.id }).from(services).where(eq(services.slug, serviceSlug)),
  ]);
  if (!company) return { error: "not_found", what: "lead" };
  if (!service) return { error: "not_found", what: "service" };
  const rows = await draftViews(
    db,
    and(
      eq(drafts.companyId, companyId),
      eq(drafts.serviceId, service.id),
      eq(drafts.roleKind, roleKind),
      before === undefined ? undefined : lt(drafts.seq, before),
    ),
    limit + 1,
  );
  return takePage(rows, limit, kind, (d) => [d.seq]);
}
