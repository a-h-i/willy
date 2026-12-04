import { beforeEach, describe, expect, test } from "bun:test";
import { COUNTRY_CODES, type CustomerProfileFields, type Service } from "@willy/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { customerProfileServices, customerProfiles, services } from "../src/db/schema";
import type { Actor } from "../src/offer/actor";
import {
  createProfile,
  deleteProfile,
  editProfile,
  type ProfileWrite,
} from "../src/offer/profiles";
import { setWhoWeAre } from "../src/offer/who-we-are";
import { heldTransaction, lockWaits, testApp } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let db: Db;
let user: { id: string; name: string };
let signIn: Awaited<ReturnType<typeof testApp>>["signIn"];

const T0 = new Date("2026-12-03T09:00:00.000Z");
const T1 = new Date("2026-12-03T10:00:00.123Z");
const T2 = new Date("2026-12-03T11:00:00.456Z");

const json = async (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const web = (): Actor => ({ userId: user.id, via: "web" });

/** A second team member writing through their own agent. */
async function agent() {
  const other = await signIn("Biff Loman", "biff@loman.example");
  return { user: other.user, actor: { userId: other.user.id, via: "claude-desktop" } };
}

const svc = (slug: string, name: string): Service => ({
  slug,
  name,
  pitch: "pitch",
  priceNotes: "",
  targetSignals: [],
  disqualifiers: [],
  priorityWeight: 0.5,
  active: false,
  rules: [],
  llmThreshold: 25,
});

const PROFILE: CustomerProfileFields = {
  name: "Scaling SaaS",
  sizeMin: 10,
  sizeMax: 200,
  regions: ["DE", "AT"],
  stages: ["series a"],
  industries: ["saas"],
  roleKinds: ["founder", "technical"],
  titles: ["cto"],
  pains: ["outages"],
  triggers: ["hiring sres"],
  serviceSlugs: [],
};

/** The profile a write answered with; fails the test on a refusal. */
function profileOf(out: ProfileWrite) {
  if (!("ok" in out) || !out.profile) throw new Error(`refused: ${JSON.stringify(out)}`);
  return out.profile;
}

beforeEach(async () => {
  ({ app, db, user, signIn } = await testApp());
});

describe("who we are", () => {
  test("the first Who we are write sends basedOn null and later writes need the stamp", async () => {
    expect(await (await json("GET", "/offer/who-we-are")).json()).toBeNull();

    const first = await json("PUT", "/offer/who-we-are", { text: "We fix sites.", basedOn: null });
    expect(first.status).toBe(200);
    const view = (await first.json()) as Record<string, unknown>;
    expect(view).toEqual({
      text: "We fix sites.",
      updatedAt: expect.stringMatching(/\.\d{3}Z$/),
      updatedBy: { id: user.id, name: user.name },
      updatedVia: "web",
    });

    const again = await json("PUT", "/offer/who-we-are", { text: "Other", basedOn: null });
    expect(again.status).toBe(409);
    const later = await json("PUT", "/offer/who-we-are", {
      text: "We fix sites fast.",
      basedOn: view.updatedAt,
    });
    expect(later.status).toBe(200);
    expect(await (await json("GET", "/offer/who-we-are")).json()).toMatchObject({
      text: "We fix sites fast.",
    });
  });

  test("a Who we are save over a newer one is changed_since naming who and via", async () => {
    const biff = await agent();
    await setWhoWeAre(db, "First", null, web(), T0);
    await setWhoWeAre(db, "Biff's", T0.toISOString(), biff.actor, T1);

    const out = await setWhoWeAre(db, "Linda's", T0.toISOString(), web(), T2);

    expect(out).toEqual({
      error: "changed_since",
      by: { id: biff.user.id, name: "Biff Loman" },
      at: T1.toISOString(),
      via: "claude-desktop",
    });
  });

  test("saving the same text again is unchanged", async () => {
    await setWhoWeAre(db, "First", null, web(), T0);
    await setWhoWeAre(db, "Second", T0.toISOString(), web(), T1);

    const stale = await setWhoWeAre(db, "Second", T0.toISOString(), web(), T2);
    const current = await setWhoWeAre(db, "Second", T1.toISOString(), web(), T2);
    const first = await setWhoWeAre(db, "Second", null, web(), T2);

    for (const out of [stale, current, first]) {
      expect(out).toMatchObject({
        ok: true,
        unchanged: true,
        view: { updatedAt: T1.toISOString() },
      });
    }
  });

  test("Who we are over 4 000 characters is invalid", async () => {
    const out = await setWhoWeAre(db, "x".repeat(4001), null, web(), T0);

    expect(out).toMatchObject({ error: "invalid", issues: [{ path: ["text"] }] });
    const res = await json("PUT", "/offer/who-we-are", { text: "x".repeat(4001), basedOn: null });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "invalid",
      issues: [{ path: ["text"], message: "At most 4000 characters" }],
    });
    expect(await (await json("GET", "/offer/who-we-are")).json()).toBeNull();
  });

  test("a Who we are basedOn written as …:00Z matches the stored …:00.000Z", async () => {
    await setWhoWeAre(db, "First", null, web(), T0);

    const out = await setWhoWeAre(db, "Second", "2026-12-03T09:00:00Z", web(), T1);

    expect(out).toMatchObject({ ok: true, unchanged: false, view: { text: "Second" } });
  });
});

describe("customer profiles", () => {
  test("a profile links services by slug and a service lists its profiles", async () => {
    await json("POST", "/services", svc("ops", "Ops audit"));
    await json("POST", "/services", svc("mail", "Mail review"));

    const res = await json("POST", "/offer/profiles", {
      ...PROFILE,
      serviceSlugs: ["ops", "mail"],
    });

    expect(res.status).toBe(201);
    const created = (await res.json()) as Record<string, unknown>;
    expect(created).toEqual({
      id: expect.any(String),
      ...PROFILE,
      serviceSlugs: undefined,
      services: [
        { slug: "mail", name: "Mail review" },
        { slug: "ops", name: "Ops audit" },
      ],
      updatedAt: expect.stringMatching(/\.\d{3}Z$/),
      updatedBy: { id: user.id, name: user.name },
      updatedVia: "web",
    });
    const services = (await (await json("GET", "/services")).json()) as {
      slug: string;
      profiles: unknown;
    }[];
    expect(services.find((s) => s.slug === "ops")?.profiles).toEqual([
      { id: created.id, name: "Scaling SaaS" },
    ]);
    expect(await (await json("GET", "/offer/profiles")).json()).toEqual([created]);
  });

  test("a profile edit without serviceSlugs keeps its links", async () => {
    await json("POST", "/services", svc("ops", "Ops audit"));
    const made = profileOf(
      await createProfile(db, { ...PROFILE, serviceSlugs: ["ops"] }, web(), T0),
    );

    const out = await editProfile(
      db,
      made.id,
      { pains: ["slow deploys"] },
      T0.toISOString(),
      web(),
      T1,
    );

    expect(profileOf(out)).toMatchObject({
      pains: ["slow deploys"],
      services: [{ slug: "ops", name: "Ops audit" }],
    });
  });

  test("an unknown service slug in a profile is invalid naming it", async () => {
    const out = await createProfile(db, { ...PROFILE, serviceSlugs: ["nope"] }, web(), T0);

    expect(out).toEqual({
      error: "invalid",
      issues: [{ path: ["serviceSlugs"], message: "Unknown service: nope" }],
    });
    expect(await db.select().from(customerProfiles)).toHaveLength(0);
    const res = await json("POST", "/offer/profiles", { ...PROFILE, serviceSlugs: ["nope"] });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "invalid",
      issues: [{ path: ["serviceSlugs"], message: "Unknown service: nope" }],
    });
  });

  test("a profile edit based on an old stamp is changed_since", async () => {
    const biff = await agent();
    const made = profileOf(await createProfile(db, PROFILE, web(), T0));
    profileOf(
      await editProfile(db, made.id, { titles: ["vp eng"] }, T0.toISOString(), biff.actor, T1),
    );

    const res = await json("PATCH", `/offer/profiles/${made.id}`, {
      titles: ["head of ops"],
      basedOn: T0.toISOString(),
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "changed_since",
      by: { id: biff.user.id, name: "Biff Loman" },
      at: T1.toISOString(),
      via: "claude-desktop",
    });
  });

  test("creating a profile name that exists with the same fields is unchanged", async () => {
    await json("POST", "/services", svc("ops", "Ops audit"));
    profileOf(await createProfile(db, { ...PROFILE, serviceSlugs: ["ops"] }, web(), T0));

    const same = await createProfile(db, { ...PROFILE, serviceSlugs: ["ops"] }, web(), T1);
    const other = await createProfile(db, { ...PROFILE, pains: ["other"] }, web(), T1);
    const unlinked = await createProfile(db, PROFILE, web(), T1);

    expect(same).toMatchObject({
      ok: true,
      unchanged: true,
      profile: { updatedAt: T0.toISOString() },
    });
    expect(other).toEqual({ error: "name_taken" });
    expect(unlinked).toEqual({ error: "name_taken" });
    expect((await json("POST", "/offer/profiles", { ...PROFILE, pains: ["x"] })).status).toBe(409);
  });

  test("saving a profile's stored values with the current basedOn is unchanged and keeps updatedAt", async () => {
    await json("POST", "/services", svc("ops", "Ops audit"));
    const made = profileOf(
      await createProfile(db, { ...PROFILE, serviceSlugs: ["ops"] }, web(), T0),
    );

    const out = await editProfile(
      db,
      made.id,
      { ...PROFILE, serviceSlugs: ["ops"] },
      T0.toISOString(),
      web(),
      T1,
    );

    expect(out).toMatchObject({
      ok: true,
      unchanged: true,
      profile: { updatedAt: T0.toISOString() },
    });
    const [row] = await db.select().from(customerProfiles).where(eq(customerProfiles.id, made.id));
    expect(row?.updatedAt).toEqual(T0);
  });

  test("a links-only edit moves updatedAt and records who and via", async () => {
    const biff = await agent();
    await json("POST", "/services", svc("ops", "Ops audit"));
    await json("POST", "/services", svc("mail", "Mail review"));
    const made = profileOf(
      await createProfile(db, { ...PROFILE, serviceSlugs: ["ops"] }, web(), T0),
    );

    const out = await editProfile(
      db,
      made.id,
      { serviceSlugs: ["mail"] },
      T0.toISOString(),
      biff.actor,
      T1,
    );

    expect(profileOf(out)).toMatchObject({
      services: [{ slug: "mail", name: "Mail review" }],
      updatedAt: T1.toISOString(),
      updatedBy: { id: biff.user.id, name: "Biff Loman" },
      updatedVia: "claude-desktop",
    });
  });

  test("two links-only edits from one basedOn at once: one saves, the other is changed_since", async () => {
    await json("POST", "/services", svc("ops", "Ops audit"));
    await json("POST", "/services", svc("mail", "Mail review"));
    const made = profileOf(await createProfile(db, PROFILE, web(), T0));

    const gate = await heldTransaction(db, (tx) =>
      tx.select().from(customerProfiles).where(eq(customerProfiles.id, made.id)).for("update"),
    );
    let outcomes: ProfileWrite[];
    try {
      const both = Promise.all([
        editProfile(db, made.id, { serviceSlugs: ["ops"] }, T0.toISOString(), web(), T1),
        editProfile(db, made.id, { serviceSlugs: ["mail"] }, T0.toISOString(), web(), T2),
      ]);
      await lockWaits(db, 2, both);
      gate.release();
      await gate.done;
      outcomes = await both;
    } finally {
      gate.release();
    }

    const saved = outcomes.filter((o) => "ok" in o);
    expect(saved).toHaveLength(1);
    expect(outcomes.filter((o) => "error" in o)).toMatchObject([{ error: "changed_since" }]);
    const [listed] = (await (await json("GET", "/offer/profiles")).json()) as {
      services: unknown;
    }[];
    expect(listed?.services).toEqual(profileOf(saved[0] as ProfileWrite).services);
  });

  test("a profile edit waits for a service row held by its deleter before it touches the links", async () => {
    await json("POST", "/services", svc("ops", "Ops audit"));
    await json("POST", "/services", svc("mail", "Mail review"));
    const made = profileOf(
      await createProfile(db, { ...PROFILE, serviceSlugs: ["mail"] }, web(), T0),
    );
    const linksOf = (tx: Parameters<Parameters<Db["transaction"]>[0]>[0]) =>
      tx
        .select()
        .from(customerProfileServices)
        .where(eq(customerProfileServices.profileId, made.id))
        .for("update", { noWait: true });

    const gate = await heldTransaction(db, (tx) =>
      tx.select().from(services).where(eq(services.slug, "mail")).for("update"),
    );
    let edit: Promise<ProfileWrite> | undefined;
    try {
      edit = editProfile(
        db,
        made.id,
        { serviceSlugs: ["mail", "ops"] },
        T0.toISOString(),
        web(),
        T1,
      );
      await lockWaits(db, 1, edit);

      expect(await db.transaction(linksOf)).toHaveLength(1);
    } finally {
      gate.release();
      await gate.done;
    }

    expect(profileOf(await edit).services.map((x) => x.slug)).toEqual(["mail", "ops"]);
  });

  test("a service deleted while a profile links it is invalid naming it", async () => {
    await json("POST", "/services", svc("ops", "Ops audit"));
    const gate = await heldTransaction(db, (tx) =>
      tx.delete(services).where(eq(services.slug, "ops")),
    );

    try {
      const creating = createProfile(db, { ...PROFILE, serviceSlugs: ["ops"] }, web(), T0);
      await lockWaits(db, 1, creating);
      gate.release();
      await gate.done;

      expect(await creating).toEqual({
        error: "invalid",
        issues: [{ path: ["serviceSlugs"], message: "Unknown service: ops" }],
      });
      expect(await db.select().from(customerProfiles)).toHaveLength(0);
    } finally {
      gate.release();
    }
  });

  test("deleting a profile twice is ok and unchanged the second time", async () => {
    const made = profileOf(await createProfile(db, PROFILE, web(), T0));

    expect(await deleteProfile(db, made.id)).toEqual({ ok: true, unchanged: false });
    expect(await deleteProfile(db, made.id)).toEqual({ ok: true, unchanged: true });
    expect((await json("DELETE", `/offer/profiles/${made.id}`)).status).toBe(404);
  });

  test("sizeMax below sizeMin is invalid", async () => {
    const res = await json("POST", "/offer/profiles", { ...PROFILE, sizeMin: 50, sizeMax: 10 });
    expect(res.status).toBe(400);

    const made = profileOf(await createProfile(db, PROFILE, web(), T0));
    const out = await editProfile(db, made.id, { sizeMax: 5 }, T0.toISOString(), web(), T1);

    expect(out).toMatchObject({ error: "invalid", issues: [{ path: ["sizeMax"] }] });
    const patched = await json("PATCH", `/offer/profiles/${made.id}`, {
      sizeMax: 5,
      basedOn: T0.toISOString(),
    });
    expect(patched.status).toBe(400);
    expect(await patched.json()).toEqual({
      error: "invalid",
      issues: [{ path: ["sizeMax"], message: "Must be at least the minimum size" }],
    });
  });

  test("a profile may list every country", async () => {
    const res = await json("POST", "/offer/profiles", { ...PROFILE, regions: [...COUNTRY_CODES] });
    expect(res.status).toBe(201);
    const [row] = await db.select().from(customerProfiles);
    expect(row?.regions).toHaveLength(COUNTRY_CODES.length);
  });

  test("a region that is not a country code is invalid", async () => {
    for (const region of ["Germany", "de", "XX"]) {
      const res = await json("POST", "/offer/profiles", { ...PROFILE, regions: [region] });
      expect(res.status).toBe(400);
    }
    expect(await db.select().from(customerProfiles)).toHaveLength(0);
  });
});
