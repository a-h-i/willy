import { beforeEach, describe, expect, test } from "bun:test";
import { type Transition, TransitionRequestSchema } from "@willy/shared";
import { asc, desc, eq, sql } from "drizzle-orm";
import type { z } from "zod";
import type { Db } from "../src/db/client";
import { companies, leads, leadTransitions, services } from "../src/db/schema";
import {
  DoNotContactPermanentError,
  NoChangeError,
  StatusConflictError,
  UnknownServiceError,
} from "../src/leads/errors";
import { ensureLead, transitionLead } from "../src/leads/lifecycle";
import { getLead } from "../src/leads/read";
import { ACTIVATED_AT, heldTransaction, lockWaits, testApp } from "./helpers";

type Setup = Awaited<ReturnType<typeof testApp>>;
type App = Setup["app"];

let app: App;
let db: Db;
let linda: Setup["user"];
let signIn: Setup["signIn"];
const t = new Date("2026-12-01T10:00:00.250Z");
const MINUTE = 60_000;
const at = (minutes: number) => new Date(t.getTime() + minutes * MINUTE);

async function createService(slug: string, name: string) {
  const [row] = await db
    .insert(services)
    .values({ slug, name, pitch: "", active: true, activatedAt: ACTIVATED_AT })
    .returning({ id: services.id });
  if (!row) throw new Error("service not created");
  return row.id;
}

/** A company with its lead in new since `t`. */
async function company(domain: string) {
  const [row] = await db.insert(companies).values({ domain, name: domain }).returning();
  if (!row) throw new Error("company not created");
  await db.transaction((tx) => ensureLead(tx, row.id, t));
  return row.id;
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

beforeEach(async () => {
  ({ app, db, user: linda, signIn } = await testApp({ now: () => at(1) }));
});

describe("user moves", () => {
  test("a user move sets the status, stamps user_acted_at once, and writes a history row by user", async () => {
    await createService("mail", "Mail review");
    const loman = await company("loman.example");

    const row = await move(loman, { to: "contacted", services: ["mail"], reason: "first call" });
    await move(loman, { to: "replied" }, at(2));

    expect(row).toEqual({
      id: expect.any(String),
      from: "new",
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
        statusAt: at(2),
        userActedAt: at(1),
      }),
    );
    expect(await moves(loman)).toEqual([
      [null, "new", "willy"],
      ["new", "contacted", "user"],
      ["contacted", "replied", "user"],
    ]);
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

  test("a move expecting new on a lead in ready, or ready on a lead in new, is a status conflict", async () => {
    const loman = await company("loman.example");
    const wagner = await company("wagner.example");
    await move(wagner, { to: "ready" }, at(1));

    await expect(
      move(loman, { to: "disqualified", expectedFrom: "ready" }, at(2)),
    ).rejects.toMatchObject({ current: "new" });
    await expect(
      move(wagner, { to: "disqualified", expectedFrom: "new" }, at(2)),
    ).rejects.toMatchObject({ current: "ready" });
    expect(await leadOf(loman)).toMatchObject({ status: "new" });
    expect(await leadOf(wagner)).toMatchObject({ status: "ready", statusAt: at(1) });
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
});

describe("a user move back to ready", () => {
  test("from contacted is a reset: a prospect in ready with a user transition marked reset", async () => {
    await createService("mail", "Mail review");
    const loman = await company("loman.example");
    await move(loman, { to: "contacted", services: ["mail"] }, at(1));

    const row = await move(loman, { to: "ready" }, at(2));

    expect(row).toMatchObject({ from: "contacted", to: "ready", reset: true });
    expect(await leadOf(loman)).toMatchObject({ status: "ready", statusAt: at(2) });
    expect((await getLead(db, loman, at(2)))?.prospect).toBe(true);
  });

  test("from disqualified, and from do not contact, is a reset", async () => {
    const loman = await company("loman.example");
    const wagner = await company("wagner.example");
    await move(loman, { to: "disqualified" }, at(1));
    await move(wagner, { to: "do_not_contact" }, at(1));

    expect(await move(loman, { to: "ready" }, at(2))).toMatchObject({ reset: true });
    expect(await move(wagner, { to: "ready" }, at(2))).toMatchObject({
      from: "do_not_contact",
      reset: true,
    });
  });

  test("from cold never contacted is a plain move", async () => {
    const loman = await company("loman.example");
    await move(loman, { to: "cold" }, at(1));

    const row = await move(loman, { to: "ready" }, at(2));

    expect(row).toMatchObject({ from: "cold", to: "ready", reset: false });
    expect((await getLead(db, loman, at(2)))?.prospect).toBe(true);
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
    await createService("mail", "Mail review");
    const loman = await company("loman.example");

    const created = await post(loman, { to: "contacted", services: ["mail"] });
    const repitch = await post(loman, { to: "contacted", services: ["mail"] });

    expect(await created.json()).toMatchObject({ by: { id: linda.id, name: "Linda Loman" } });
    expect(await repitch.json()).toMatchObject({ by: { id: linda.id, name: "Linda Loman" } });
    expect(await history(loman)).toEqual([
      ["contacted", "user", "Linda Loman"],
      ["contacted", "user", "Linda Loman"],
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
