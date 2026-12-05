import { beforeEach, describe, expect, test } from "bun:test";
import type { ContactUrl, FACTS_TIERS } from "@willy/shared";
import { silentLogger } from "@willy/shared/log";
import { asc, eq, sql } from "drizzle-orm";
import { type ContactReader, mergeContacts } from "../src/contacts/merge";
import type { Db } from "../src/db/client";
import { companies, contacts, issues, leads, signals } from "../src/db/schema";
import { putResult } from "../src/flows/results";
import { type IssueRecorder, issueRecorder } from "../src/issues/record";
import { refreshProspects } from "../src/leads/refresh-prospects";
import { requestReevaluation } from "../src/reevaluation/mark";
import { captureLogs, drainReevaluations, resetDb, seedUser, testDb } from "./helpers";

let db: Db;
let recorder: IssueRecorder;
const t = new Date("2026-12-01T10:00:00.000Z");
const at = (minutes: number) => new Date(t.getTime() + minutes * 60_000);
const ABOUT = "https://loman.example/about";
const TEAM = "https://loman.example/team";

async function createCompany(domain = "loman.example") {
  const [row] = await db.insert(companies).values({ domain, name: domain }).returning();
  if (!row) throw new Error("company not created");
  return row;
}

const leader = (name: string, urls: string[], role: "founder" | "ceo" | "cto" = "ceo") => ({
  kind: "leader" as const,
  value: { name, role },
  sources: urls.map((url) => ({ url })),
  jobId: null,
});

/** Lands one facts tier with these leaders and runs the re-evaluation pass. */
async function land(
  companyId: string,
  tier: (typeof FACTS_TIERS)[number],
  leaders: ReturnType<typeof leader>[],
  now: Date,
) {
  await db.transaction(async (tx) => {
    await putResult(tx, companyId, tier, { findings: leaders }, null, now);
    await requestReevaluation(tx, companyId, now, { merge: true });
  });
  await drainReevaluations(db, now, recorder);
}

const contactsOf = (companyId: string) =>
  db.select().from(contacts).where(eq(contacts.companyId, companyId)).orderBy(asc(contacts.name));

const urlsOf = (urls: ContactUrl[]) =>
  urls.map((u) => ({ url: u.url, verified: u.verified, sources: u.sources.map((s) => s.source) }));

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
  recorder = issueRecorder(db, silentLogger, () => t);
});

describe("contacts from leader facts", () => {
  test("a facts merge with two leaders creates two contacts with their source pages as unverified leader-fact URLs", async () => {
    const loman = await createCompany();

    await land(
      loman.id,
      "wikidata",
      [leader("Willy Loman", [ABOUT], "founder"), leader("Biff Loman", [`${TEAM}/`], "cto")],
      t,
    );

    const rows = await contactsOf(loman.id);
    expect(rows.map((c) => [c.name, c.nameKey, c.roleKinds, urlsOf(c.urls)])).toEqual([
      [
        "Biff Loman",
        "biff loman",
        ["technical"],
        [{ url: TEAM, verified: false, sources: ["leader_signal"] }],
      ],
      [
        "Willy Loman",
        "willy loman",
        ["founder"],
        [{ url: ABOUT, verified: false, sources: ["leader_signal"] }],
      ],
    ]);
    expect(rows[1]?.urls[0]?.sources[0]).toEqual({
      source: "leader_signal",
      ref: "leader:willy loman",
      seenAt: t.toISOString(),
    });
    expect(rows.map((c) => [c.createdAt, c.updatedAt, c.hiddenAt])).toEqual([
      [t, t, null],
      [t, t, null],
    ]);
  });

  test("the same leader from two tiers is one contact with one badge per source page", async () => {
    const loman = await createCompany();
    await db.transaction(async (tx) => {
      await putResult(
        tx,
        loman.id,
        "wikidata",
        { findings: [leader("Willy Loman", [ABOUT])] },
        null,
        t,
      );
      await putResult(
        tx,
        loman.id,
        "site",
        { findings: [leader("Wílly  Loman", [TEAM, ABOUT], "founder")] },
        null,
        t,
      );
      await requestReevaluation(tx, loman.id, t, { merge: true });
    });
    await drainReevaluations(db, t, recorder);

    const rows = await contactsOf(loman.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.roleKinds).toEqual(["founder", "executive"]);
    expect(rows[0]?.urls.map((u) => [u.url, u.sources.length])).toEqual([
      [ABOUT, 1],
      [TEAM, 1],
    ]);
  });

  test("a leader found again on another page gains that page as a URL", async () => {
    const loman = await createCompany();
    await land(loman.id, "wikidata", [leader("Willy Loman", [ABOUT])], t);

    await land(loman.id, "wikidata", [leader("Willy Loman", [TEAM])], at(5));

    const [willy] = await contactsOf(loman.id);
    expect(willy?.urls.map((u) => u.url)).toEqual([ABOUT, TEAM]);
    expect(willy?.updatedAt).toEqual(at(5));
  });

  test("a merge with nothing new writes nothing and leaves updated_at", async () => {
    const loman = await createCompany();
    await land(loman.id, "wikidata", [leader("Willy Loman", [ABOUT])], t);

    const outcome = await db.transaction((tx) => mergeContacts(tx, loman.id, at(5)));
    await land(loman.id, "wikidata", [leader("Willy Loman", [ABOUT])], at(10));

    expect(outcome).toEqual({ created: 0, updated: 0, skipped: 0 });
    const [willy] = await contactsOf(loman.id);
    expect(willy?.updatedAt).toEqual(t);
    expect(willy?.urls[0]?.sources).toHaveLength(1);
  });

  test("a title a person set is not overwritten by the merge", async () => {
    const loman = await createCompany();
    const titled =
      (title: string): ContactReader =>
      async () => [
        {
          name: "Willy Loman",
          title,
          roleKinds: ["sales"],
          urls: [{ url: ABOUT, source: "leader_signal" }],
        },
      ];
    await db.transaction((tx) => mergeContacts(tx, loman.id, t, [titled("Salesman")]));
    await db
      .update(contacts)
      .set({ title: "Traveling salesman", userFields: ["title"] })
      .where(eq(contacts.companyId, loman.id));

    const outcome = await db.transaction((tx) =>
      mergeContacts(tx, loman.id, at(5), [titled("Head of Sales")]),
    );

    expect(outcome).toEqual({ created: 0, updated: 0, skipped: 0 });
    const [willy] = await contactsOf(loman.id);
    expect(willy?.title).toBe("Traveling salesman");
  });

  test("a hidden contact is not revived by the merge", async () => {
    const loman = await createCompany();
    const user = await seedUser(db);
    await land(loman.id, "wikidata", [leader("Willy Loman", [ABOUT])], t);
    await db
      .update(contacts)
      .set({ hiddenAt: at(1), hiddenBy: user.id })
      .where(eq(contacts.companyId, loman.id));

    await land(loman.id, "wikidata", [leader("Willy Loman", [TEAM])], at(5));

    const rows = await contactsOf(loman.id);
    expect(rows.map((c) => [c.hiddenAt, c.updatedAt, c.urls.map((u) => u.url)])).toEqual([
      [at(1), t, [ABOUT]],
    ]);
  });

  test("a removed URL is not re-added by the merge", async () => {
    const loman = await createCompany();
    const user = await seedUser(db);
    await land(loman.id, "wikidata", [leader("Willy Loman", [ABOUT])], t);
    const [willy] = await contactsOf(loman.id);
    const removed = (willy?.urls ?? []).map((u) => ({
      ...u,
      removedAt: at(1).toISOString(),
      removedBy: user.id,
    }));
    await db.update(contacts).set({ urls: removed }).where(eq(contacts.companyId, loman.id));

    await land(loman.id, "wikidata", [leader("Willy Loman", [ABOUT, TEAM])], at(5));

    const [after] = await contactsOf(loman.id);
    expect(after?.urls.map((u) => [u.url, u.removedAt ?? null, u.sources.length])).toEqual([
      [ABOUT, at(1).toISOString(), 1],
      [TEAM, null, 1],
    ]);
  });

  test("a failing contacts merge does not undo the facts merge and logs no name or URL", async () => {
    const logs = captureLogs();
    recorder = issueRecorder(db, logs.logger, () => t);
    const loman = await createCompany();
    await db.execute(sql`CREATE OR REPLACE FUNCTION willy_test_fault() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'contacts merge broke'; END $$`);
    await db.execute(sql`CREATE TRIGGER willy_test_fault BEFORE INSERT ON contacts
      FOR EACH ROW EXECUTE FUNCTION willy_test_fault()`);
    try {
      await land(loman.id, "wikidata", [leader("Willy Loman", [ABOUT])], t);
    } finally {
      await db.execute(sql`DROP TRIGGER willy_test_fault ON contacts`);
      await db.execute(sql`DROP FUNCTION willy_test_fault()`);
    }

    const keys = await db
      .select({ key: signals.key })
      .from(signals)
      .where(eq(signals.companyId, loman.id));
    expect(keys).toEqual([{ key: "leader:willy loman" }]);
    expect(await contactsOf(loman.id)).toEqual([]);
    expect(await db.select().from(issues)).toMatchObject([
      { kind: "merge_failed", detail: { domain: "loman.example", merge: "contacts" }, count: 1 },
    ]);
    const logged = logs.lines.join("\n");
    expect(logged).toContain("merge_failed");
    expect(logged).not.toContain("Willy");
    expect(logged).not.toContain(ABOUT);
  });

  test("a leader with no http URL makes no contact and is counted as skipped", async () => {
    const loman = await createCompany();
    const reader: ContactReader = async () => [
      {
        name: "Willy Loman",
        roleKinds: ["other"],
        urls: [{ url: "ftp://loman.example", source: "leader_signal" }],
      },
      { name: "Biff Loman", roleKinds: ["other"], urls: [{ url: ABOUT, source: "leader_signal" }] },
    ];

    const outcome = await db.transaction((tx) => mergeContacts(tx, loman.id, t, [reader]));

    expect(outcome).toEqual({ created: 1, updated: 0, skipped: 1 });
    expect((await contactsOf(loman.id)).map((c) => c.name)).toEqual(["Biff Loman"]);
  });

  test("a contact hidden without who hid it is refused", async () => {
    const loman = await createCompany();
    await land(loman.id, "wikidata", [leader("Willy Loman", [ABOUT])], t);

    const halfHidden = async () => {
      await db
        .update(contacts)
        .set({ hiddenAt: at(1) })
        .where(eq(contacts.companyId, loman.id));
    };

    await expect(halfHidden()).rejects.toThrow();
    expect((await contactsOf(loman.id)).map((c) => c.hiddenAt)).toEqual([null]);
  });

  test("--contacts creates contacts for prospects with leaders and no contact, and a second run creates none", async () => {
    const loman = await createCompany("loman.example");
    const wagner = await createCompany("wagner.example");
    const biff = await createCompany("biff.example");
    await createCompany("charley.example");
    for (const [company, name, status] of [
      [loman, "Willy Loman", "ready"],
      [wagner, "Howard Wagner", "new"],
      [biff, "Biff Loman", "disqualified"],
    ] as const) {
      await db.insert(leads).values({ companyId: company.id, status, statusAt: t });
      await db.insert(signals).values({
        companyId: company.id,
        step: "facts",
        type: "leader",
        key: `leader:${name.toLowerCase()}`,
        url: `https://${company.domain}/about`,
        strength: "strong",
        observedAt: t,
        value: {
          name,
          role: "ceo",
          provider: "site",
          sources: [`https://${company.domain}/about`],
        },
      });
    }
    const refresh = async (limit = 200) =>
      (await refreshProspects(db, t, { flows: ["contacts"], limit, dryRun: false })).contacts;
    const none = { queued: 0, alreadyQueued: 0, deferred: 0, skipped: 0, failed: 0 };

    expect(await refresh(1)).toEqual({ ...none, queued: 1 });
    expect(await refresh()).toEqual({ ...none, queued: 1 });
    expect(await refresh()).toEqual(none);
    expect((await contactsOf(loman.id)).map((c) => c.name)).toEqual(["Willy Loman"]);
    expect((await contactsOf(wagner.id)).map((c) => c.name)).toEqual(["Howard Wagner"]);
    expect(await contactsOf(biff.id)).toEqual([]);
  });
});
