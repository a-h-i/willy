import { beforeEach, describe, expect, test } from "bun:test";
import type { ContactRole, ContactsView, ContactUrl, Signal } from "@willy/shared";
import { eq } from "drizzle-orm";
import { suggest } from "../src/contacts/addressee";
import { listContacts } from "../src/contacts/read";
import type { Db } from "../src/db/client";
import {
  companies,
  contacts,
  customerProfileServices,
  customerProfiles,
  leads,
  ruleResults,
  services,
  signals,
} from "../src/db/schema";
import { ACTIVATED, insertFit, testApp } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

const NOW = new Date("2026-12-01T10:00:00.000Z");
const UNKNOWN_ID = "0b5e6c1e-2a43-4c6e-9d7c-5d3f8c0e1a01";
let app: App;
let db: Db;
let user: { id: string; name: string };
let seq = 0;

/** A company with a lead in `new`, named after its domain unless given a name. */
async function lead(domain: string, name = domain) {
  const [row] = await db.insert(companies).values({ domain, name }).returning();
  if (!row) throw new Error("company not created");
  await db.insert(leads).values({ companyId: row.id, status: "new", statusAt: NOW });
  return row.id;
}

async function service(slug: string) {
  const [row] = await db
    .insert(services)
    .values({ slug, name: `Service ${slug}`, pitch: "p", ...ACTIVATED, llmThreshold: 25 })
    .returning({ id: services.id });
  if (!row) throw new Error("service not created");
  return row.id;
}

/** Gives the lead a current fit of this score for the service, with its rules passed. */
async function fit(companyId: string, serviceId: string, score: number) {
  await db.insert(ruleResults).values({
    companyId,
    serviceId,
    score: 30,
    passed: true,
    disqualified: false,
    matches: [],
    rulesUpdatedAt: NOW,
    evaluatedAt: NOW,
  });
  await insertFit(db, { companyId, serviceId, score });
}

async function profile(
  name: string,
  serviceIds: string[],
  fields: {
    titles?: string[];
    roleKinds?: ContactRole[];
    sizeMin?: number;
    sizeMax?: number;
    regions?: string[];
  } = {},
) {
  const [row] = await db
    .insert(customerProfiles)
    .values({ name, ...fields, createdAt: NOW, updatedAt: NOW })
    .returning({ id: customerProfiles.id });
  if (!row) throw new Error("profile not created");
  for (const serviceId of serviceIds) {
    await db.insert(customerProfileServices).values({ profileId: row.id, serviceId });
  }
  return row.id;
}

async function fact(companyId: string, signal: Pick<Signal, "type" | "value">, key: string) {
  await db.insert(signals).values({
    companyId,
    step: "facts",
    type: signal.type,
    value: signal.value,
    key,
    url: "https://loman.example/about",
    strength: "strong",
    observedAt: NOW,
  });
}

const teamSize = (companyId: string, count: number) =>
  fact(
    companyId,
    {
      type: "team_size",
      value: { count, provider: "site", sources: ["https://loman.example/about"] },
    },
    `team_size:${count}`,
  );

const url = (
  href: string,
  opts: { verified?: boolean; source?: ContactUrl["sources"][number] } = {},
): ContactUrl => ({
  url: href,
  verified: opts.verified ?? false,
  sources: [opts.source ?? { source: "leader_signal", ref: "leader:x", seenAt: NOW.toISOString() }],
});

async function contact(
  companyId: string,
  name: string,
  fields: { title?: string; roleKinds?: ContactRole[]; email?: string; urls?: ContactUrl[] } = {},
) {
  seq += 1;
  const [row] = await db
    .insert(contacts)
    .values({
      companyId,
      name,
      nameKey: name.toLowerCase(),
      title: fields.title ?? null,
      roleKinds: fields.roleKinds ?? ["technical"],
      email: fields.email ?? null,
      emailSource: fields.email ? "user" : null,
      urls: fields.urls ?? [url(`https://loman.example/people/${seq}`)],
      createdAt: NOW,
      updatedAt: NOW,
    })
    .returning({ id: contacts.id });
  if (!row) throw new Error("contact not created");
  return row.id;
}

const suggestionOf = async (companyId: string) => {
  const found = (await suggest(db, [companyId], NOW)).get(companyId);
  if (!found) throw new Error("no suggestion");
  return found;
};

const addresseeFor = async (companyId: string, roleKind: ContactRole, serviceId: string) =>
  (await suggestionOf(companyId)).addressees.find(
    (a) => a.roleKind === roleKind && a.serviceId === serviceId,
  )?.contactId;

const list = async (companyId: string) => {
  const view = await listContacts(db, companyId, NOW);
  if (!view) throw new Error("no view");
  return view;
};

beforeEach(async () => {
  ({ app, db, user } = await testApp({ now: () => NOW }));
});

describe("proposed addressees", () => {
  test("the proposed technical addressee is the contact whose title matches the most profile keywords", async () => {
    const loman = await lead("loman.example");
    const platform = await service("platform");
    await fit(loman, platform, 80);
    await profile("Platform teams", [platform], { titles: ["platform", "infrastructure"] });
    await profile("Ops teams", [platform], { titles: ["devops"] });
    await contact(loman, "Biff Loman", { title: "Platform engineer" });
    const happy = await contact(loman, "Happy Loman", {
      title: "Head of Platform, Infrastructure and DevOps",
    });

    expect(await addresseeFor(loman, "technical", platform)).toBe(happy);
  });

  test("a profile title matches at a word start, so CTO never matches Sales Director", async () => {
    const loman = await lead("loman.example");
    const platform = await service("platform");
    await fit(loman, platform, 80);
    await profile("Technical leaders", [platform], { titles: ["CTO", "engineer"] });
    const director = await contact(loman, "Aaron Loman", {
      title: "Sales Director",
      roleKinds: ["technical"],
      email: "aaron@loman.example",
    });
    const engineer = await contact(loman, "Zed Loman", { title: "Engineering lead" });
    await contact(loman, "Bernard Loman", { title: "Director", roleKinds: ["sales"] });

    expect(await addresseeFor(loman, "technical", platform)).toBe(engineer);
    const view = await list(loman);
    expect(view.contacts.find((c) => c.id === director)?.matchedProfiles).toEqual([]);
  });

  test("a tie goes to the contact with an email, then more verified URLs", async () => {
    const loman = await lead("loman.example");
    const wagner = await lead("wagner.example");
    const platform = await service("platform");
    await fit(loman, platform, 80);
    await fit(wagner, platform, 80);
    await contact(loman, "Aaron Bernard", { title: "Architect" });
    const mailed = await contact(loman, "Zed Bernard", {
      title: "Architect",
      email: "zed@loman.example",
    });
    await contact(wagner, "Aaron Wagner", { title: "Architect" });
    const verified = await contact(wagner, "Zed Wagner", {
      title: "Architect",
      urls: [url("https://github.com/zed", { verified: true })],
    });

    expect(await addresseeFor(loman, "technical", platform)).toBe(mailed);
    expect(await addresseeFor(wagner, "technical", platform)).toBe(verified);
  });

  test("a profile whose size range excludes the company's known team size is not in play, and one with unknown team size is", async () => {
    const loman = await lead("loman.example");
    const wagner = await lead("wagner.example");
    const platform = await service("platform");
    await fit(loman, platform, 80);
    await fit(wagner, platform, 80);
    await teamSize(loman, 20);
    const large = await profile("Large companies", [platform], { sizeMin: 100 });
    const any = await profile("Anyone", [platform]);

    const inPlay = (await suggest(db, [loman, wagner], NOW)) as Map<
      string,
      Awaited<ReturnType<typeof suggestionOf>>
    >;

    expect(inPlay.get(loman)?.profilesInPlay.get(platform)).toEqual([any]);
    expect(inPlay.get(wagner)?.profilesInPlay.get(platform)?.toSorted()).toEqual(
      [large, any].toSorted(),
    );
  });

  test("a lead with no passing service proposes no addressee and still lists contacts", async () => {
    const loman = await lead("loman.example");
    const platform = await service("platform");
    await fit(loman, platform, 30);
    await contact(loman, "Biff Loman", { title: "CTO" });

    const suggestion = await suggestionOf(loman);
    const view = await list(loman);

    expect(suggestion.passing).toEqual([]);
    expect(suggestion.addressees).toEqual([]);
    expect(view.contacts.map((c) => [c.name, c.proposedFor])).toEqual([["Biff Loman", []]]);
  });

  test("suggest for three companies returns each company's addressees", async () => {
    const platform = await service("platform");
    const ids: string[] = [];
    const expected = new Map<string, string>();
    for (const domain of ["loman.example", "wagner.example", "charley.example"]) {
      const id = await lead(domain);
      await fit(id, platform, 80);
      expected.set(id, await contact(id, `CTO of ${domain}`, { title: "CTO" }));
      ids.push(id);
    }

    const suggestions = await suggest(db, ids, NOW);

    for (const id of ids) {
      expect(suggestions.get(id)?.addressees).toEqual([
        { roleKind: "technical", serviceId: platform, contactId: expected.get(id) as string },
      ]);
      expect(suggestions.get(id)?.passing.map((p) => p.slug)).toEqual(["platform"]);
    }
  });
});

describe("listing contacts", () => {
  test("a contact matches the profiles whose roles or titles fit it", async () => {
    const loman = await lead("loman.example");
    const platform = await service("platform");
    await fit(loman, platform, 80);
    const byRole = await profile("Engineering leaders", [platform], { roleKinds: ["technical"] });
    const byTitle = await profile("Sales engineers", [platform], { titles: ["sales"] });
    await profile("Product people", [platform], { roleKinds: ["product"] });
    await contact(loman, "Biff Loman", { title: "Sales engineer", roleKinds: ["technical"] });

    const [biff] = (await list(loman)).contacts;

    expect(biff?.matchedProfiles).toEqual([
      { id: byRole, name: "Engineering leaders" },
      { id: byTitle, name: "Sales engineers" },
    ]);
  });

  test("proposed addressees come first", async () => {
    const loman = await lead("loman.example");
    const platform = await service("platform");
    await fit(loman, platform, 80);
    await profile("Platform teams", [platform], { titles: ["platform"] });
    await contact(loman, "Aaron Loman", { title: "Engineer" });
    await contact(loman, "Zed Loman", { title: "Platform lead" });
    await contact(loman, "Bernard Loman", { title: "Sales", roleKinds: ["sales"] });

    const view = await list(loman);

    expect(view.contacts.map((c) => [c.name, c.proposedFor])).toEqual([
      ["Zed Loman", [{ roleKind: "technical", serviceSlug: "platform" }]],
      ["Bernard Loman", [{ roleKind: "sales", serviceSlug: "platform" }]],
      ["Aaron Loman", []],
    ]);
  });

  test("a lead without a LinkedIn URL gets a people-search link", async () => {
    const loman = await lead("loman.example", "Loman Brothers");
    const wagner = await lead("wagner.example");
    await contact(loman, "Willy Loman", { urls: [url("https://github.com/willy")] });
    await contact(wagner, "Howard Wagner", {
      urls: [url("https://www.linkedin.com/in/howard")],
    });

    expect((await list(loman)).peopleSearchUrl).toBe(
      "https://www.linkedin.com/search/results/people/?keywords=Loman%20Brothers",
    );
    expect((await list(wagner)).peopleSearchUrl).toBeNull();
  });

  test("an unknown lead is 404", async () => {
    const res = await app.request(`/leads/${UNKNOWN_ID}/contacts`);

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });

  test("the contacts route shows visible URLs with their kind, scrape state and badge labels, and hidden contacts apart", async () => {
    const loman = await lead("loman.example");
    const seenAt = NOW.toISOString();
    await contact(loman, "Willy Loman", {
      title: "Salesman",
      roleKinds: ["sales"],
      email: "willy@loman.example",
      urls: [
        url("https://linkedin.com/in/willy", {
          verified: true,
          source: { source: "user", by: user.id, seenAt },
        }),
        url("https://loman.example/team", {
          source: { source: "assistant", ref: "claude-code", seenAt },
        }),
        { ...url("https://loman.example/about"), removedAt: seenAt, removedBy: user.id },
      ],
    });
    const biff = await contact(loman, "Biff Loman");
    await db
      .update(contacts)
      .set({ hiddenAt: NOW, hiddenBy: user.id })
      .where(eq(contacts.id, biff));

    const res = await app.request(`/leads/${loman}/contacts`);

    expect(res.status).toBe(200);
    const view = (await res.json()) as ContactsView;
    expect(view.contacts).toHaveLength(1);
    expect(view.contacts[0]).toMatchObject({
      name: "Willy Loman",
      title: "Salesman",
      roleKinds: ["sales"],
      email: "willy@loman.example",
      emailSource: "user",
      knownPersonally: false,
      updatedAt: seenAt,
      urls: [
        {
          url: "https://linkedin.com/in/willy",
          kind: "linkedin",
          scrape: "blocked",
          verified: true,
          sources: [{ source: "user", label: user.name, seenAt }],
        },
        {
          url: "https://loman.example/team",
          kind: "company_site",
          scrape: "allowed",
          verified: false,
          sources: [{ source: "assistant", label: "claude-code", seenAt }],
        },
      ],
    });
    expect(view.hidden).toEqual([
      {
        id: biff,
        name: "Biff Loman",
        hiddenAt: seenAt,
        hiddenBy: { id: user.id, name: user.name },
      },
    ]);
    expect(view.peopleSearchUrl).toBeNull();
  });
});
