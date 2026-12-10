import { beforeEach, describe, expect, test } from "bun:test";
import type { ContactRole, ContactsView, ContactUrl } from "@willy/shared";
import { eq } from "drizzle-orm";
import { listContacts } from "../src/contacts/read";
import type { Db } from "../src/db/client";
import { companies, contacts, leads } from "../src/db/schema";
import { testApp } from "./helpers";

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

const list = async (companyId: string) => {
  const view = await listContacts(db, companyId);
  if (!view) throw new Error("no view");
  return view;
};

beforeEach(async () => {
  ({ app, db, user } = await testApp({ now: () => NOW }));
});

describe("listing contacts", () => {
  test("contacts are listed by name", async () => {
    const loman = await lead("loman.example");
    await contact(loman, "Zed Loman", { roleKinds: ["founder"] });
    await contact(loman, "Aaron Loman");
    await contact(loman, "Bernard Loman", { roleKinds: ["sales"] });

    expect((await list(loman)).contacts.map((c) => c.name)).toEqual([
      "Aaron Loman",
      "Bernard Loman",
      "Zed Loman",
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
