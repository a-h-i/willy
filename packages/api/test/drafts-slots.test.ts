import { beforeEach, describe, expect, test } from "bun:test";
import type { ContactRole, LeadSlots } from "@willy/shared";
import { and, eq, isNull } from "drizzle-orm";
import { hideContact, saveContact } from "../src/contacts/save";
import type { Db } from "../src/db/client";
import {
  companies,
  contacts,
  customerProfileServices,
  customerProfiles,
  drafts,
  fits,
  leads,
  leadTransitions,
  ruleResults,
  services,
} from "../src/db/schema";
import { outdatedReasons } from "../src/drafts/outdated";
import { saveDraft } from "../src/drafts/save";
import { leadSlots } from "../src/drafts/slots";
import type { Actor } from "../src/offer/actor";
import { setWhoWeAre } from "../src/offer/who-we-are";
import { ACTIVATED, countingDb, insertFit, testApp } from "./helpers";

const NOW = new Date("2026-12-01T10:00:00.000Z");
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);

let db: Db;
let person: Actor;
let app: Awaited<ReturnType<typeof testApp>>["app"];

beforeEach(async () => {
  const made = await testApp({ now: () => NOW });
  ({ db, app } = made);
  person = { userId: made.user.id, via: "web" };
});

async function lead(domain = "loman.example") {
  const [row] = await db.insert(companies).values({ domain, name: domain }).returning();
  if (!row) throw new Error("company not created");
  await db.insert(leads).values({ companyId: row.id, status: "new", statusAt: NOW });
  return row.id;
}

async function service(slug: string) {
  const [row] = await db
    .insert(services)
    .values({ slug, name: `Service ${slug}`, pitch: "p", llmThreshold: 25, ...ACTIVATED })
    .returning({ id: services.id });
  if (!row) throw new Error("service not created");
  return row.id;
}

/** Gives the lead a current fit for the service, superseding the one it had. */
async function fit(
  companyId: string,
  serviceId: string,
  score = 80,
  trigger: "first" | "signal_flagged" | "evidence_changed" = "first",
) {
  await db
    .update(fits)
    .set({ supersededAt: NOW })
    .where(
      and(eq(fits.companyId, companyId), eq(fits.serviceId, serviceId), isNull(fits.supersededAt)),
    );
  await db
    .insert(ruleResults)
    .values({
      companyId,
      serviceId,
      score: 30,
      passed: true,
      disqualified: false,
      matches: [],
      rulesUpdatedAt: NOW,
      evaluatedAt: NOW,
    })
    .onConflictDoNothing();
  return insertFit(db, { companyId, serviceId, score }, { trigger });
}

async function contact(
  companyId: string,
  name: string,
  roleKinds: ContactRole[],
  title: string | null = null,
) {
  const [row] = await db
    .insert(contacts)
    .values({
      companyId,
      name,
      nameKey: name.toLowerCase(),
      title,
      roleKinds,
      knownPersonally: true,
      createdAt: NOW,
      updatedAt: NOW,
    })
    .returning({ id: contacts.id });
  if (!row) throw new Error("contact not created");
  return row.id;
}

async function profile(name: string, roleKinds: ContactRole[], serviceId?: string) {
  const [row] = await db
    .insert(customerProfiles)
    .values({ name, roleKinds, createdAt: NOW, updatedAt: NOW })
    .returning({ id: customerProfiles.id });
  if (!row) throw new Error("profile not created");
  if (serviceId) await db.insert(customerProfileServices).values({ profileId: row.id, serviceId });
  return row.id;
}

async function draft(
  companyId: string,
  slug: string,
  role: ContactRole,
  contactId: string,
  when = NOW,
  body = "Body",
) {
  const out = await saveDraft(
    db,
    companyId,
    {
      serviceSlug: slug,
      roleKind: role,
      contactId,
      channels: { email: { subject: "Hello", body } },
    },
    person,
    when,
  );
  if (!("ok" in out)) throw new Error(`save refused: ${JSON.stringify(out)}`);
  return out.draft;
}

async function slots(companyId: string, now = at(60)): Promise<LeadSlots> {
  const out = await leadSlots(db, companyId, now);
  if (!out) throw new Error("lead not found");
  return out;
}

const names = (list: LeadSlots["suggested"]) =>
  list.map((s) => `${s.roleKind}/${s.service.slug}/${s.addressee?.name ?? "-"}`);

describe("suggested slots", () => {
  test("a lead with a founder and a technical contact and two passing services has four suggested slots, best fit first", async () => {
    const loman = await lead();
    const strong = await service("pentest");
    const weak = await service("audit");
    await fit(loman, strong, 90);
    await fit(loman, weak, 70);
    await contact(loman, "Biff Loman", ["founder"]);
    await contact(loman, "Happy Loman", ["technical"]);

    const out = await slots(loman);

    expect(names(out.suggested)).toEqual([
      "founder/pentest/Biff Loman",
      "technical/pentest/Happy Loman",
      "founder/audit/Biff Loman",
      "technical/audit/Happy Loman",
    ]);
    expect(out.suggested[0]).toMatchObject({
      service: { slug: "pentest", fitScore: 90, passing: true },
      state: "missing",
      outdated: [],
      current: null,
      versions: 0,
    });
    expect(out.noLongerSuggested).toEqual([]);
  });

  test("a role whose profiles list it first comes before the others for that service", async () => {
    const loman = await lead();
    const pentest = await service("pentest");
    await fit(loman, pentest);
    await contact(loman, "Biff Loman", ["founder"]);
    await contact(loman, "Happy Loman", ["technical"]);
    await profile("CTO at a scale-up", ["technical", "founder"], pentest);

    const out = await slots(loman);

    expect(names(out.suggested)).toEqual([
      "technical/pentest/Happy Loman",
      "founder/pentest/Biff Loman",
    ]);
  });

  test("a slot whose service stopped passing is no longer suggested and keeps its versions", async () => {
    const loman = await lead();
    const pentest = await service("pentest");
    await fit(loman, pentest, 80);
    const biff = await contact(loman, "Biff Loman", ["founder"]);
    await draft(loman, "pentest", "founder", biff);
    await draft(loman, "pentest", "founder", biff, at(5), "Better body");
    await db.update(services).set({ active: false }).where(eq(services.id, pentest));

    const out = await slots(loman);

    expect(out.suggested).toEqual([]);
    expect(out.noLongerSuggested).toHaveLength(1);
    expect(out.noLongerSuggested[0]).toMatchObject({
      service: { slug: "pentest", fitScore: 80, passing: false },
      roleKind: "founder",
      addressee: null,
      state: "current",
      versions: 2,
    });
    expect(out.noLongerSuggested[0]?.current?.contact.id).toBe(biff);
  });

  test("a contacted lead lists its slots with drafts as no longer suggested", async () => {
    const loman = await lead();
    const pentest = await service("pentest");
    await fit(loman, pentest);
    await contact(loman, "Happy Loman", ["technical"]);
    const biff = await contact(loman, "Biff Loman", ["founder"]);
    await draft(loman, "pentest", "founder", biff);
    await db.update(leads).set({ status: "contacted" }).where(eq(leads.companyId, loman));
    await db
      .insert(leadTransitions)
      .values({ companyId: loman, toStatus: "contacted", actor: "user", at: at(1) });

    const out = await slots(loman);

    expect(out.suggested).toEqual([]);
    expect(names(out.noLongerSuggested)).toEqual(["founder/pentest/-"]);
  });

  test("a slot whose only contact is hidden is no longer suggested while its service still passes", async () => {
    const loman = await lead();
    const pentest = await service("pentest");
    await fit(loman, pentest, 80);
    const biff = await contact(loman, "Biff Loman", ["founder"]);
    await draft(loman, "pentest", "founder", biff);
    await hideContact(db, biff, person, at(1));

    const out = await slots(loman);

    expect(out.suggested).toEqual([]);
    expect(out.noLongerSuggested[0]?.service).toMatchObject({ slug: "pentest", passing: true });
  });

  test("a drafted suggested slot is listed once", async () => {
    const loman = await lead();
    const pentest = await service("pentest");
    await fit(loman, pentest);
    const biff = await contact(loman, "Biff Loman", ["founder"]);
    await draft(loman, "pentest", "founder", biff);

    const out = await slots(loman);

    expect(names(out.suggested)).toEqual(["founder/pentest/Biff Loman"]);
    expect(out.noLongerSuggested).toEqual([]);
  });

  test("slots no longer suggested come latest version first", async () => {
    const loman = await lead();
    const first = await service("audit");
    const second = await service("pentest");
    const biff = await contact(loman, "Biff Loman", ["founder"]);
    await draft(loman, "audit", "founder", biff, at(1));
    await draft(loman, "pentest", "founder", biff, at(2));
    await draft(loman, "audit", "founder", biff, at(3), "Later body");
    await db.update(services).set({ active: false }).where(eq(services.id, first));
    await db.update(services).set({ active: false }).where(eq(services.id, second));

    const out = await slots(loman);

    expect(out.noLongerSuggested.map((s) => s.service.slug)).toEqual(["audit", "pentest"]);
  });

  test("a suggested slot shows the fit's own score, not the one adjusted for flagged citations", async () => {
    const loman = await lead();
    const pentest = await service("pentest");
    await contact(loman, "Biff Loman", ["founder"]);
    await db.insert(ruleResults).values({
      companyId: loman,
      serviceId: pentest,
      score: 30,
      passed: true,
      disqualified: false,
      matches: [],
      rulesUpdatedAt: NOW,
      evaluatedAt: NOW,
    });
    const keys = ["tech:a", "tech:b", "tech:c", "tech:d"];
    await insertFit(
      db,
      {
        companyId: loman,
        serviceId: pentest,
        score: 90,
        rationale: [{ text: "Cited.", citationKeys: keys }],
      },
      { flagged: ["tech:a"] },
    );

    const out = await slots(loman);

    expect(out.suggested[0]?.service).toMatchObject({ fitScore: 90, passing: true });
  });

  test("the lead's slots are 404 for an unknown lead", async () => {
    expect(await leadSlots(db, "0b5e6c1e-2a43-4c6e-9d7c-5d3f8c0e1a01", NOW)).toBeNull();
  });

  test("the slots route answers the lead's slots", async () => {
    const loman = await lead();
    const pentest = await service("pentest");
    await fit(loman, pentest);
    await contact(loman, "Biff Loman", ["founder"]);

    const res = await app.request(`/leads/${loman}/drafts`);
    const missing = await app.request("/leads/0b5e6c1e-2a43-4c6e-9d7c-5d3f8c0e1a01/drafts");

    expect(res.status).toBe(200);
    expect(names(((await res.json()) as LeadSlots).suggested)).toEqual([
      "founder/pentest/Biff Loman",
    ]);
    expect(missing.status).toBe(404);
  });
});

describe("outdated drafts", () => {
  async function drafted() {
    const loman = await lead();
    const pentest = await service("pentest");
    await fit(loman, pentest, 80);
    const biff = await contact(loman, "Biff Loman", ["founder"]);
    const saved = await draft(loman, "pentest", "founder", biff);
    return { loman, pentest, biff, saved };
  }

  const reasons = async (loman: string) => (await slots(loman)).suggested[0]?.outdated;

  test("a newer fit makes the current version outdated and a flag copy does not", async () => {
    const { loman, pentest } = await drafted();
    await fit(loman, pentest, 80, "signal_flagged");
    expect(await reasons(loman)).toEqual([]);
    const flagged = await slots(loman);
    expect(flagged.suggested[0]?.state).toBe("current");
    expect(flagged.noLongerSuggested).toEqual([]);

    await fit(loman, pentest, 85, "evidence_changed");

    expect(await reasons(loman)).toEqual(["newer_fit"]);
    expect((await slots(loman)).suggested[0]?.state).toBe("outdated");
  });

  test("a version saved with no fit is outdated once a fit arrives", async () => {
    const loman = await lead();
    const pentest = await service("pentest");
    const biff = await contact(loman, "Biff Loman", ["founder"]);
    const saved = await draft(loman, "pentest", "founder", biff);
    expect(saved.fit).toBeNull();
    expect((await slots(loman)).noLongerSuggested[0]?.outdated).toEqual([]);

    await fit(loman, pentest);

    expect(await reasons(loman)).toEqual(["fit_arrived"]);
  });

  test("editing Who we are after a save makes it outdated", async () => {
    const { loman } = await drafted();
    await setWhoWeAre(db, "We break things politely", null, person, at(1));
    expect(await reasons(loman)).toEqual(["who_we_are_changed"]);
  });

  test("Who we are saved at the same moment as the draft does not make it outdated", async () => {
    const { loman } = await drafted();
    await setWhoWeAre(db, "We break things politely", null, person, NOW);
    expect(await reasons(loman)).toEqual([]);
  });

  test("a profile updated at the same moment as the save does not make it outdated", async () => {
    const loman = await lead();
    const pentest = await service("pentest");
    await profile("CTO at a scale-up", ["technical"], pentest);
    await fit(loman, pentest);
    const biff = await contact(loman, "Biff Loman", ["founder"]);
    await draft(loman, "pentest", "founder", biff, NOW);
    expect(await reasons(loman)).toEqual([]);
  });

  test("a draft whose addressee was hidden is outdated for that reason", async () => {
    const { loman, biff } = await drafted();
    await contact(loman, "Happy Loman", ["founder"]);
    await hideContact(db, biff, person, at(1));
    expect(await reasons(loman)).toEqual(["contact_hidden"]);
  });

  test("a profile linked to the service after the save makes it outdated", async () => {
    const { loman, pentest } = await drafted();

    await profile("CTO at a scale-up", ["technical"], pentest);

    expect(await reasons(loman)).toEqual(["profile_linked"]);
  });

  test("a contact edited after the save makes it outdated and a merge with nothing new does not", async () => {
    const { loman, biff } = await drafted();

    const same = await saveContact(
      db,
      loman,
      { contactId: biff, name: "Biff Loman" },
      person,
      at(5),
    );
    expect(same).toMatchObject({ unchanged: true });
    expect(await reasons(loman)).toEqual([]);

    await saveContact(db, loman, { contactId: biff, title: "Founder and CEO" }, person, at(10));

    expect(await reasons(loman)).toEqual(["contact_changed"]);
  });

  test("a profile changed or removed after the save is told apart", async () => {
    const loman = await lead();
    const pentest = await service("pentest");
    const kept = await profile("CTO at a scale-up", ["technical"], pentest);
    const gone = await profile("Head of security", ["technical"], pentest);
    await fit(loman, pentest);
    const biff = await contact(loman, "Biff Loman", ["founder"]);
    const saved = await draft(loman, "pentest", "founder", biff, NOW);

    await db
      .update(customerProfiles)
      .set({ updatedAt: at(5) })
      .where(eq(customerProfiles.id, kept));
    await db.delete(customerProfiles).where(eq(customerProfiles.id, gone));

    expect((await outdatedReasons(db, [saved.id])).get(saved.id)).toEqual([
      "profile_changed",
      "profile_removed",
    ]);
  });

  test("outdated reasons for 50 drafts take one query", async () => {
    const loman = await lead();
    const pentest = await service("pentest");
    await fit(loman, pentest);
    const ids: string[] = [];
    for (let i = 0; i < 50; i += 1) {
      const who = await contact(loman, `Person ${i}`, ["other"]);
      const [row] = await db
        .insert(drafts)
        .values({
          companyId: loman,
          roleKind: "other",
          serviceId: pentest,
          contactId: who,
          channels: { email: { subject: "", body: "" }, linkedinNote: "", linkedinFollowup: "" },
          authorId: person.userId,
          via: "web",
          createdAt: NOW,
          supersededAt: i === 0 ? null : NOW,
        })
        .returning({ id: drafts.id });
      if (row) ids.push(row.id);
    }
    const counted = await countingDb();
    try {
      const out = await outdatedReasons(counted.db, ids);

      expect(out.size).toBe(50);
      expect(counted.count()).toBe(1);
    } finally {
      await counted.close();
    }
  });
});
