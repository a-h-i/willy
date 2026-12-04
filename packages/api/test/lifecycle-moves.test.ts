import { beforeEach, describe, expect, test } from "bun:test";
import {
  type Rule,
  type Service,
  type Signal,
  signalKey,
  type Transition,
  TransitionRequestSchema,
} from "@willy/shared";
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import type { z } from "zod";
import type { Db } from "../src/db/client";
import {
  companies,
  feedbackEvents,
  fits,
  jobs,
  leads,
  leadTransitions,
  services,
  signalFirstSeen,
  signals,
} from "../src/db/schema";
import { requalifyLead } from "../src/leads/actions";
import {
  DoNotContactPermanentError,
  NoChangeError,
  StatusConflictError,
  UnknownServiceError,
} from "../src/leads/errors";
import { transitionLead } from "../src/leads/lifecycle";
import { refreshLead } from "../src/leads/refresh";
import { sweepSettledFits } from "../src/qualify/sweep";
import { evaluateCompany } from "../src/rules/evaluate";
import { factsDone } from "./facts-done";
import { ACTIVATED_AT, heldTransaction, insertFit, lockWaits, testApp } from "./helpers";

type Setup = Awaited<ReturnType<typeof testApp>>;
type App = Setup["app"];

let app: App;
let db: Db;
let linda: Setup["user"];
let signIn: Setup["signIn"];
const t = new Date("2026-12-01T10:00:00.250Z");
const MINUTE = 60_000;
const at = (minutes: number) => new Date(t.getTime() + minutes * MINUTE);

const MX_GOOGLE: Rule = {
  id: "mx-google",
  label: "Uses Google mail",
  kind: "signal",
  filter: 's.type == "mx_provider" && s.value.provider == "Google"',
  test: { op: "exists" },
  effect: { points: 30 },
};

const MX: Signal = {
  step: "dns",
  type: "mx_provider",
  value: { provider: "Google" },
  url: "https://loman.example",
  strength: "medium",
  evidence: "MX 1 aspmx.l.google.example",
  observedAt: new Date(t.getTime() - 24 * 60 * MINUTE).toISOString(),
};
const MX_KEY = signalKey(MX);

async function createService(slug: string, name: string) {
  const input: Service = {
    slug,
    name,
    pitch: "",
    priceNotes: "",
    targetSignals: [],
    disqualifiers: [],
    priorityWeight: 1,
    active: true,
    rules: [MX_GOOGLE],
    llmThreshold: 25,
  };
  const [row] = await db
    .insert(services)
    .values({ ...input, activatedAt: ACTIVATED_AT })
    .returning({ id: services.id });
  if (!row) throw new Error("service not created");
  return row.id;
}

/** A company with a Google mail signal whose rules were evaluated at `t`, so it has a lead in new. */
async function company(domain: string) {
  const [row] = await db.insert(companies).values({ domain, name: domain }).returning();
  if (!row) throw new Error("company not created");
  await factsDone(db, row.id, t);
  await db.insert(signals).values({
    companyId: row.id,
    step: MX.step,
    type: MX.type,
    value: MX.value,
    url: MX.url,
    strength: MX.strength,
    evidence: MX.evidence ?? null,
    observedAt: new Date(MX.observedAt),
    key: MX_KEY,
  });
  await db
    .insert(signalFirstSeen)
    .values({ companyId: row.id, key: MX_KEY, firstSeenAt: new Date(MX.observedAt) });
  await db.transaction((tx) => evaluateCompany(tx, row.id, t));
  return row.id;
}

/** Replaces the company's current fit with one of the given score and refreshes the lead at `now`. */
async function fitted(companyId: string, serviceId: string, score: number, now: Date) {
  await db
    .update(fits)
    .set({ supersededAt: now })
    .where(and(eq(fits.companyId, companyId), isNull(fits.supersededAt)));
  await insertFit(db, {
    companyId,
    serviceId,
    score,
    rationale: [{ text: "Mail runs on Google.", citationKeys: [MX_KEY] }],
    disqualifiers: [],
    citations: [],
    ruleScore: 30,
    model: "qwen3:32b",
    promptVersion: "qualify-v2",
    createdAt: now,
  });
  await db.transaction((tx) => refreshLead(tx, companyId, now));
}

const move = (
  companyId: string,
  request: z.input<typeof TransitionRequestSchema>,
  now: Date = at(1),
) => transitionLead(db, companyId, TransitionRequestSchema.parse(request), now, linda.id);

async function leadOf(companyId: string) {
  const [row] = await db.select().from(leads).where(eq(leads.companyId, companyId));
  if (!row) throw new Error("lead missing");
  return row;
}

const moves = async (companyId: string) =>
  (
    await db
      .select()
      .from(leadTransitions)
      .where(eq(leadTransitions.companyId, companyId))
      .orderBy(asc(leadTransitions.at), sql`${leadTransitions.fromStatus} IS NOT NULL`)
  ).map((h) => [h.fromStatus, h.toStatus, h.actor]);

const eventsOf = (companyId: string) =>
  db
    .select()
    .from(feedbackEvents)
    .where(eq(feedbackEvents.companyId, companyId))
    .orderBy(asc(feedbackEvents.createdAt));

beforeEach(async () => {
  ({ app, db, user: linda, signIn } = await testApp({ now: () => at(1) }));
});

describe("user moves", () => {
  test("a user move sets the status, stamps user_acted_at once, and writes a history row by user and a feedback event naming the state it left", async () => {
    const mail = await createService("mail", "Mail review");
    const loman = await company("loman.example");
    await fitted(loman, mail, 80, t);

    const row = await move(loman, { to: "contacted", services: ["mail"], reason: "first call" });
    await move(loman, { to: "replied" }, at(2));

    expect(row).toEqual({
      id: expect.any(String),
      from: "ready",
      to: "contacted",
      actor: "user",
      reason: "first call",
      verdict: null,
      reset: false,
      services: [{ slug: "mail", name: "Mail review" }],
      at: at(1).toISOString(),
      by: { id: linda.id, name: "Linda Loman" },
    });
    expect(await leadOf(loman)).toEqual(
      expect.objectContaining({
        status: "replied",
        statusReason: null,
        statusAt: at(2),
        userActedAt: at(1),
      }),
    );
    expect(await moves(loman)).toEqual([
      [null, "new", "willy"],
      ["new", "ready", "willy"],
      ["ready", "contacted", "user"],
      ["contacted", "replied", "user"],
    ]);
    const events = await eventsOf(loman);
    expect(events.map((e) => [e.kind, e.reason])).toEqual([
      ["contacted", "first call"],
      ["replied", null],
    ]);
    expect(events[0]?.context).toMatchObject({ from: "ready", status: "ready", score: 80 });
    expect(events[1]?.context).toMatchObject({ from: "contacted", status: "contacted" });
  });

  test("contacted with two services records both names; an unknown slug is refused and nothing is written", async () => {
    await createService("mail", "Mail review");
    await createService("ops", "Ops audit");
    const loman = await company("loman.example");
    const wagner = await company("wagner.example");

    const row = await move(loman, { to: "contacted", services: ["ops", "mail"] });

    expect(row.services).toEqual([
      { slug: "mail", name: "Mail review" },
      { slug: "ops", name: "Ops audit" },
    ]);
    await expect(move(wagner, { to: "contacted", services: ["mail", "nope"] })).rejects.toThrow(
      UnknownServiceError,
    );
    expect(await leadOf(wagner)).toMatchObject({ status: "new", userActedAt: null });
    expect(await moves(wagner)).toEqual([[null, "new", "willy"]]);
    expect(await eventsOf(wagner)).toEqual([]);
  });

  test("any move is allowed: talking → contacted, won → talking, disqualified → ready", async () => {
    await createService("mail", "Mail review");
    const loman = await company("loman.example");

    await move(loman, { to: "talking" }, at(1));
    await move(loman, { to: "contacted", services: ["mail"] }, at(2));
    await move(loman, { to: "won" }, at(3));
    await move(loman, { to: "talking" }, at(4));
    await move(loman, { to: "disqualified", reason: "no budget" }, at(5));
    await move(loman, { to: "ready" }, at(6));

    expect((await moves(loman)).slice(1)).toEqual([
      ["new", "talking", "user"],
      ["talking", "contacted", "user"],
      ["contacted", "won", "user"],
      ["won", "talking", "user"],
      ["talking", "disqualified", "user"],
      ["disqualified", "ready", "user"],
    ]);
    expect(await leadOf(loman)).toEqual(
      expect.objectContaining({ status: "ready", statusAt: at(6) }),
    );
  });

  test("leaving do not contact other than by a reset to ready is refused; setting it again changes nothing and keeps its time", async () => {
    const loman = await company("loman.example");
    const first = await move(loman, { to: "do_not_contact", reason: "asked us not to" }, at(1));

    await expect(move(loman, { to: "cold" }, at(2))).rejects.toThrow(DoNotContactPermanentError);
    const again = await move(loman, { to: "do_not_contact" }, at(3));

    expect(again).toEqual(first);
    expect(await leadOf(loman)).toEqual(
      expect.objectContaining({ status: "do_not_contact", statusAt: at(1) }),
    );
    expect(await moves(loman)).toHaveLength(2);
    expect((await eventsOf(loman)).map((e) => e.kind)).toEqual(["do_not_contact"]);
  });

  test("moving to the current state is refused; contacted again with services writes one re-pitch row and moves status_at", async () => {
    await createService("mail", "Mail review");
    await createService("ops", "Ops audit");
    const loman = await company("loman.example");
    const wagner = await company("wagner.example");
    await move(loman, { to: "disqualified" }, at(1));

    await expect(move(loman, { to: "disqualified" }, at(2))).rejects.toThrow(NoChangeError);
    await move(wagner, { to: "contacted", services: ["mail"] }, at(1));
    const repitch = await move(wagner, { to: "contacted", services: ["ops"] }, at(2));

    expect(await moves(loman)).toHaveLength(2);
    expect(repitch).toMatchObject({
      from: "contacted",
      to: "contacted",
      services: [{ slug: "ops", name: "Ops audit" }],
    });
    expect(await moves(wagner)).toHaveLength(3);
    expect(await leadOf(wagner)).toEqual(
      expect.objectContaining({ status: "contacted", statusAt: at(2) }),
    );
  });

  test("a move with a stale expectedFrom is refused with the current status", async () => {
    await createService("mail", "Mail review");
    const loman = await company("loman.example");
    await move(loman, { to: "contacted", services: ["mail"] }, at(1));

    const refused = move(loman, { to: "replied", expectedFrom: "talking" }, at(2));

    await expect(refused).rejects.toThrow(StatusConflictError);
    await expect(refused).rejects.toMatchObject({ current: "contacted" });
    expect(await leadOf(loman)).toEqual(
      expect.objectContaining({ status: "contacted", statusAt: at(1) }),
    );
  });

  test("a do-not-contact lead with a stale expectedFrom answers do_not_contact_permanent", async () => {
    const loman = await company("loman.example");
    await move(loman, { to: "do_not_contact" }, at(1));

    await expect(move(loman, { to: "cold", expectedFrom: "talking" }, at(2))).rejects.toThrow(
      DoNotContactPermanentError,
    );
  });

  test("a move expecting ready lands on a prospect in new, whoever moved it last, and on a lead reset by a move back to ready; expecting new on a lead once contacted is a conflict", async () => {
    const mail = await createService("mail", "Mail review");
    const loman = await company("loman.example");
    await fitted(loman, mail, 80, t);
    await fitted(loman, mail, 40, at(1));
    const wagner = await company("wagner.example");
    await move(wagner, { to: "ready" }, at(1));
    const biff = await company("biff.example");
    await move(biff, { to: "contacted", services: ["mail"] }, at(1));
    const happy = await company("happy.example");
    await move(happy, { to: "contacted", services: ["mail"] }, at(1));
    await move(happy, { to: "ready" }, at(2));

    await move(loman, { to: "disqualified", expectedFrom: "ready" }, at(2));
    await move(wagner, { to: "disqualified", expectedFrom: "new" }, at(2));
    await expect(
      move(biff, { to: "disqualified", expectedFrom: "new" }, at(2)),
    ).rejects.toMatchObject({ current: "contacted" });
    await move(happy, { to: "disqualified", expectedFrom: "new" }, at(3));

    expect(await leadOf(loman)).toEqual(
      expect.objectContaining({ status: "disqualified", statusAt: at(2) }),
    );
    expect(await leadOf(wagner)).toEqual(
      expect.objectContaining({ status: "disqualified", statusAt: at(2) }),
    );
  });

  test("two moves of one lead at once: one lands, the other is a status conflict", async () => {
    await createService("mail", "Mail review");
    const loman = await company("loman.example");
    await move(loman, { to: "contacted", services: ["mail"] }, at(1));
    const holder = await heldTransaction(db, (tx) =>
      tx.select().from(companies).where(eq(companies.id, loman)).for("update"),
    );

    const both = Promise.allSettled([
      move(loman, { to: "replied", expectedFrom: "contacted" }, at(2)),
      move(loman, { to: "talking", expectedFrom: "contacted" }, at(2)),
    ]);
    await lockWaits(db, 2);
    holder.release();
    await holder.done;
    const results = await both;

    const landed = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    const refused = results.flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
    expect(landed).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(refused[0]).toBeInstanceOf(StatusConflictError);
    expect(refused[0]).toMatchObject({ current: (landed[0] as Transition).to });
    expect(await moves(loman)).toHaveLength(3);
  });

  test("after a user move a new fit leaves the status alone and writes no history row", async () => {
    const mail = await createService("mail", "Mail review");
    const loman = await company("loman.example");
    await move(loman, { to: "contacted", services: ["mail"] }, at(1));

    await fitted(loman, mail, 80, at(2));

    expect(await leadOf(loman)).toEqual(
      expect.objectContaining({ status: "contacted", statusAt: at(1), score: 80 }),
    );
    expect(await moves(loman)).toHaveLength(2);
  });

  test("a refresh waiting on a user's move sees that the user acted", async () => {
    const mail = await createService("mail", "Mail review");
    const loman = await company("loman.example");
    await fitted(loman, mail, 80, t);
    const holder = await heldTransaction(db, (tx) =>
      tx.select().from(companies).where(eq(companies.id, loman)).for("update"),
    );

    const moving = move(loman, { to: "disqualified" }, at(1));
    await lockWaits(db, 1);
    const refreshing = db.transaction(async (tx) => {
      await tx.select().from(companies).where(eq(companies.id, loman)).for("update");
      await refreshLead(tx, loman, at(2));
    });
    await lockWaits(db, 2);
    holder.release();
    await Promise.all([holder.done, moving, refreshing]);

    expect(await leadOf(loman)).toEqual(
      expect.objectContaining({ status: "disqualified", rankedAt: at(2) }),
    );
    expect(await moves(loman)).toEqual([
      [null, "new", "willy"],
      ["new", "ready", "willy"],
      ["ready", "disqualified", "user"],
    ]);
  });

  test("after a user move the fit sweep queues nothing for the lead; re-qualify still queues a fit", async () => {
    await createService("mail", "Mail review");
    const loman = await company("loman.example");
    const wagner = await company("wagner.example");
    await move(loman, { to: "disqualified" }, at(1));

    expect(await sweepSettledFits(db, at(2))).toBe(1);
    const queued = await db.select({ key: jobs.idempotencyKey }).from(jobs);
    expect(queued.map((j) => j.key?.split(":")[1])).toEqual([wagner]);

    expect(await requalifyLead(db, loman, undefined, at(3), linda.id)).toEqual({
      queued: 1,
      skipped: [],
    });
  });

  test("a contacted lead a user dragged back to ready is reset, so willy moves it to new when its fit drops below the cutoff", async () => {
    const mail = await createService("mail", "Mail review");
    const loman = await company("loman.example");
    await fitted(loman, mail, 80, t);
    await move(loman, { to: "contacted", services: ["mail"] }, at(1));
    await move(loman, { to: "ready" }, at(2));

    await fitted(loman, mail, 40, at(3));

    expect(await leadOf(loman)).toEqual(
      expect.objectContaining({
        status: "new",
        statusReason: "below_cutoff",
        statusAt: at(3),
      }),
    );
    expect((await moves(loman)).at(-1)).toEqual(["ready", "new", "willy"]);
  });
});

describe("transition route", () => {
  const post = (companyId: string, body: unknown) =>
    app.request(`/leads/${companyId}/transitions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const errorOf = async (res: Response) => ((await res.json()) as { error: string }).error;

  test("contacted with an unactivated service pitched is refused naming it, and an activated service that is now inactive can still be pitched", async () => {
    await createService("mail", "Mail review");
    await createService("ops", "Ops audit");
    await db
      .update(services)
      .set({ activatedAt: null, active: false })
      .where(eq(services.slug, "ops"));
    await db.update(services).set({ active: false }).where(eq(services.slug, "mail"));
    const loman = await company("loman.example");
    const wagner = await company("wagner.example");

    const refused = await post(wagner, { to: "contacted", services: ["mail", "ops"] });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: "service_not_activated", services: ["ops"] });
    expect(await leadOf(wagner)).toMatchObject({ status: "new", userActedAt: null });
    expect(await moves(wagner)).toEqual([[null, "new", "willy"]]);

    const row = await move(loman, { to: "contacted", services: ["mail"] });
    expect(row.services).toEqual([{ slug: "mail", name: "Mail review" }]);
  });

  test("POST transitions answers 201 with the row, 404 for an unknown company and the three 409 codes", async () => {
    await createService("mail", "Mail review");
    const loman = await company("loman.example");
    const wagner = await company("wagner.example");

    const created = await post(loman, { to: "contacted", services: ["mail"] });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({
      from: "new",
      to: "contacted",
      actor: "user",
      services: [{ slug: "mail", name: "Mail review" }],
      at: at(1).toISOString(),
    });

    expect((await post(crypto.randomUUID(), { to: "lost" })).status).toBe(404);
    const unknown = await post(loman, { to: "won", services: ["nope"] });
    expect([unknown.status, await errorOf(unknown)]).toEqual([400, "unknown_service"]);
    const invalid = await post(loman, { to: "contacted" });
    expect([invalid.status, await errorOf(invalid)]).toEqual([400, "invalid_request"]);

    const stale = await post(loman, { to: "replied", expectedFrom: "ready" });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: "status_conflict", status: "contacted" });
    const same = await post(loman, { to: "contacted", services: [] });
    expect(same.status).toBe(400);
    const repitch = await post(loman, { to: "contacted", services: ["mail"] });
    expect(repitch.status).toBe(201);
    await post(loman, { to: "replied" });
    const again = await post(loman, { to: "replied" });
    expect([again.status, await errorOf(again)]).toEqual([409, "no_change"]);

    await post(wagner, { to: "do_not_contact" });
    const leave = await post(wagner, { to: "cold" });
    expect([leave.status, await errorOf(leave)]).toEqual([409, "do_not_contact_permanent"]);
  });

  const history = async (companyId: string) => {
    const res = await app.request(`/leads/${companyId}/log`);
    const page = (await res.json()) as { items: { kind: string; transition?: Transition }[] };
    return page.items.flatMap((i) =>
      i.transition ? [[i.transition.to, i.transition.actor, i.transition.by?.name ?? null]] : [],
    );
  };

  test("a user's move records who made it and the history names them", async () => {
    const mail = await createService("mail", "Mail review");
    const loman = await company("loman.example");
    await fitted(loman, mail, 80, at(0.5));

    const created = await post(loman, { to: "contacted", services: ["mail"] });
    const repitch = await post(loman, { to: "contacted", services: ["mail"] });

    expect(await created.json()).toMatchObject({ by: { id: linda.id, name: "Linda Loman" } });
    expect(await repitch.json()).toMatchObject({ by: { id: linda.id, name: "Linda Loman" } });
    expect(await history(loman)).toEqual([
      ["contacted", "user", "Linda Loman"],
      ["contacted", "user", "Linda Loman"],
      ["ready", "willy", null],
      ["new", "willy", null],
    ]);
    const [latest] = await db
      .select({ userId: leadTransitions.userId })
      .from(leadTransitions)
      .where(eq(leadTransitions.companyId, loman))
      .orderBy(desc(leadTransitions.at))
      .limit(1);
    expect(latest?.userId).toBe(linda.id);
  });

  test("willy's moves have no by", async () => {
    const mail = await createService("mail", "Mail review");
    const loman = await company("loman.example");
    await fitted(loman, mail, 80, at(0.5));
    await fitted(loman, mail, 10, at(1));

    expect(await history(loman)).toEqual([
      ["new", "willy", null],
      ["ready", "willy", null],
      ["new", "willy", null],
    ]);
    const rows = await db
      .select({ userId: leadTransitions.userId })
      .from(leadTransitions)
      .where(eq(leadTransitions.companyId, loman));
    expect(rows.map((r) => r.userId)).toEqual([null, null, null]);
  });

  test("a second user's move names the second user", async () => {
    const loman = await company("loman.example");
    const biff = await signIn("Biff Loman", "biff@loman.example");
    await move(loman, { to: "talking" }, at(0.5));

    const res = await biff.request(`/leads/${loman}/transitions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ to: "do_not_contact" }),
    });
    const again = await post(loman, { to: "do_not_contact" });

    expect(await res.json()).toMatchObject({ by: { id: biff.user.id, name: "Biff Loman" } });
    expect(await again.json()).toMatchObject({ by: { id: biff.user.id, name: "Biff Loman" } });
    expect(await history(loman)).toEqual([
      ["do_not_contact", "user", "Biff Loman"],
      ["talking", "user", "Linda Loman"],
      ["new", "willy", null],
    ]);
  });
});
