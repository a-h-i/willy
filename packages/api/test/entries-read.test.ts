import { beforeEach, describe, expect, test } from "bun:test";
import type { AttachmentPage, LeadStatus, LogItem, LogPage } from "@willy/shared";
import type { Db } from "../src/db/client";
import {
  attachments,
  companies,
  leadEntries,
  leads,
  leadTransitionServices,
  leadTransitions,
  services,
} from "../src/db/schema";
import { objectKey } from "../src/entries/attachments";
import { contentDisposition, logItemsByIds } from "../src/entries/read";
import { encodeCursor } from "../src/pagination";
import { testApp } from "./helpers";
import { type MemoryStore, memoryStore } from "./memory-store";

type Setup = Awaited<ReturnType<typeof testApp>>;

const t = new Date("2026-12-01T10:00:00.250Z");
const MINUTE = 60_000;
const at = (minutes: number) => new Date(t.getTime() + minutes * MINUTE);
const UNKNOWN_ID = "0b5e6c1e-2a43-4c6e-9d7c-5d3f8c0e1a01";

let store: MemoryStore;
let setup: Setup;
let db: Db;

async function start(storage: MemoryStore | null = store) {
  setup = await testApp({ now: () => t, storage });
  db = setup.db;
}

async function lead(domain = "loman.example"): Promise<string> {
  const [row] = await db.insert(companies).values({ domain, name: domain }).returning();
  if (!row) throw new Error("company insert returned no row");
  await db.insert(leads).values({ companyId: row.id, status: "ready", statusAt: t });
  return row.id;
}

async function entry(companyId: string, createdAt: Date, text = "Called Howard.", id?: string) {
  const [row] = await db
    .insert(leadEntries)
    .values({ id, companyId, userId: setup.user.id, text, createdAt })
    .returning({ id: leadEntries.id });
  return row?.id as string;
}

async function move(
  companyId: string,
  to: LeadStatus,
  when: Date,
  extra: { id?: string; userId?: string } = {},
) {
  const [row] = await db
    .insert(leadTransitions)
    .values({
      id: extra.id,
      companyId,
      fromStatus: null,
      toStatus: to,
      actor: extra.userId ? "user" : "willy",
      at: when,
      userId: extra.userId,
    })
    .returning({ id: leadTransitions.id });
  return row?.id as string;
}

type AttachmentState = "pending" | "attached" | "deleting" | "discarded";

async function file(
  companyId: string,
  opts: {
    entryId?: string;
    state?: AttachmentState;
    filename?: string;
    contentType?: string;
    createdAt?: Date;
    id?: string;
  } = {},
) {
  const id = opts.id ?? crypto.randomUUID();
  const state = opts.state ?? "attached";
  await db.insert(attachments).values({
    id,
    companyId,
    entryId: state === "attached" || state === "deleting" ? opts.entryId : null,
    uploadedBy: setup.user.id,
    objectKey: objectKey(companyId, id),
    filename: opts.filename ?? "pitch.pdf",
    contentType: opts.contentType ?? "application/pdf",
    sizeBytes: 1_000,
    createdAt: opts.createdAt ?? t,
    deletedAt: state === "deleting" || state === "discarded" ? t : null,
  });
  return id;
}

const get = (path: string) => setup.app.request(path);
const logPage = async (companyId: string, query = "") => {
  const res = await get(`/leads/${companyId}/log${query}`);
  expect(res.status).toBe(200);
  return (await res.json()) as LogPage;
};
const keyOf = (item: LogItem) =>
  item.kind === "entry" ? `entry:${item.entry.id}` : `status:${item.transition.id}`;

/** Follows `nextCursor` to the end, returning every page's items. */
async function allPages(path: string, limit: number) {
  const pages: LogItem[][] = [];
  let cursor: string | null = null;
  do {
    const query: string = `?limit=${limit}${cursor ? `&cursor=${cursor}` : ""}`;
    const res = await get(`${path}${query}`);
    expect(res.status).toBe(200);
    const page = (await res.json()) as LogPage;
    pages.push(page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return pages;
}

beforeEach(async () => {
  store = memoryStore();
  await start();
});

describe("the log", () => {
  test("the log interleaves entries and status rows newest first", async () => {
    const id = await lead();
    const first = await move(id, "new", at(0));
    const note = await entry(id, at(1), "Sent the brochure.");
    const second = await move(id, "ready", at(2));
    const later = await entry(id, at(3), "Biff called back.");

    const page = await logPage(id);
    expect(page.items.map(keyOf)).toEqual([
      `entry:${later}`,
      `status:${second}`,
      `entry:${note}`,
      `status:${first}`,
    ]);
    expect(page.items.map((item) => item.at)).toEqual(
      [at(3), at(2), at(1), at(0)].map((d) => d.toISOString()),
    );
    expect(page.nextCursor).toBeNull();
  });

  test("paging the log with limit 2 visits every item once across both kinds", async () => {
    const id = await lead();
    const expected: string[] = [];
    for (let i = 0; i < 4; i++) {
      for (let j = 0; j < 3; j++) {
        expected.push(`status:${await move(id, "ready", at(i))}`);
        expected.push(`entry:${await entry(id, at(i), `note ${i}.${j}`)}`);
      }
    }
    expected.push(`entry:${await entry(id, at(9))}`);

    const pages = await allPages(`/leads/${id}/log`, 2);
    const seen = pages.flat().map(keyOf);
    expect(pages.map((p) => p.length)).toEqual([...Array(12).fill(2), 1]);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.toSorted()).toEqual(expected.toSorted());
    const keys = pages.flat().map((item) => [item.at, keyOf(item).split(":")[1] as string]);
    expect(keys).toEqual(
      keys.toSorted(([a1, i1], [a2, i2]) =>
        a1 === a2 ? (i2 ?? "").localeCompare(i1 ?? "") : (a2 ?? "").localeCompare(a1 ?? ""),
      ),
    );
  });

  test("a page deep in a long history reads only its own rows", async () => {
    const id = await lead();
    await db.insert(leadEntries).values(
      Array.from({ length: 300 }, (_, i) => ({
        companyId: id,
        userId: setup.user.id,
        text: `note ${i}`,
        createdAt: at(2 * i),
      })),
    );
    await db.insert(leadTransitions).values(
      Array.from({ length: 300 }, (_, i) => ({
        companyId: id,
        toStatus: "ready" as const,
        actor: "willy" as const,
        reason: `move ${i}`,
        at: at(2 * i + 1),
      })),
    );
    // The cursor sits on entry 150 (minute 300): next come move 149 (minute 299), then entry 149.
    const cursor = encodeCursor("lead.log", [
      at(300).toISOString(),
      "ffffffff-ffff-4fff-bfff-ffffffffffff",
    ]);
    const lower = encodeCursor("lead.log", [
      at(300).toISOString(),
      "00000000-0000-4000-8000-000000000000",
    ]);

    const page = await logPage(id, `?limit=2&cursor=${cursor}`);
    expect(page.items.map((item) => item.at)).toEqual(
      [at(300), at(299)].map((d) => d.toISOString()),
    );
    expect(page.items[0]).toMatchObject({ kind: "entry", entry: { text: "note 150" } });
    expect(page.items[1]).toMatchObject({ kind: "status", transition: { reason: "move 149" } });
    expect(page.nextCursor).not.toBeNull();
    expect(page.entryCount).toBe(300);

    const below = await logPage(id, `?limit=2&cursor=${lower}`);
    expect(below.items).toMatchObject([
      { kind: "status", transition: { reason: "move 149" } },
      { kind: "entry", entry: { text: "note 149" } },
    ]);
  });

  test("an entry in the log carries its author and attachments; a status row carries its services and who set it", async () => {
    const id = await lead();
    const note = await entry(id, at(5), "Two files.");
    const second = await file(id, {
      entryId: note,
      filename: "b.png",
      contentType: "image/png",
      createdAt: at(1),
    });
    const firstFile = await file(id, { entryId: note, filename: "a.pdf", createdAt: at(0) });
    await file(id, { entryId: note, state: "deleting", filename: "gone.pdf", createdAt: at(2) });
    const [service] = await db
      .insert(services)
      .values({ slug: "audit", name: "Audit", pitch: "" })
      .returning();
    const biff = await setup.signIn("Biff Loman", "biff@loman.example");
    const moved = await move(id, "contacted", at(4), { userId: biff.user.id });
    await db
      .insert(leadTransitionServices)
      .values({ transitionId: moved, serviceId: service?.id as string, serviceName: "Audit" });
    await move(id, "ready", at(3));

    const page = await logPage(id);
    expect(page.items).toEqual([
      {
        kind: "entry",
        at: at(5).toISOString(),
        entry: {
          id: note,
          text: "Two files.",
          author: { id: setup.user.id, name: "Linda Loman" },
          createdAt: at(5).toISOString(),
          attachments: [
            {
              id: firstFile,
              entryId: note,
              filename: "a.pdf",
              contentType: "application/pdf",
              size: 1_000,
              createdAt: at(0).toISOString(),
              preview: null,
              inline: true,
            },
            {
              id: second,
              entryId: note,
              filename: "b.png",
              contentType: "image/png",
              size: 1_000,
              createdAt: at(1).toISOString(),
              preview: "image",
              inline: true,
            },
          ],
        },
      },
      {
        kind: "status",
        at: at(4).toISOString(),
        transition: {
          id: moved,
          from: null,
          to: "contacted",
          actor: "user",
          reason: null,
          verdict: null,
          reset: false,
          services: [{ slug: "audit", name: "Audit" }],
          at: at(4).toISOString(),
          by: { id: biff.user.id, name: "Biff Loman" },
        },
      },
      expect.objectContaining({
        kind: "status",
        transition: expect.objectContaining({ actor: "willy", services: [], by: null }),
      }),
    ]);
  });

  test("entryCount counts user entries only", async () => {
    const id = await lead();
    const other = await lead("wagner.example");
    await entry(id, at(0));
    await entry(id, at(1));
    await move(id, "ready", at(2));
    await move(id, "contacted", at(3));
    await entry(other, at(0));

    const page = await logPage(id, "?limit=1");
    expect(page.entryCount).toBe(2);
    expect((await logPage(await lead("oliver.example"))).entryCount).toBe(0);
  });

  test("a cursor outside years 1 to 9999 is rejected", async () => {
    const id = await lead();
    const cursor = encodeCursor("lead.log", ["0000-01-01T00:00:00.000Z", UNKNOWN_ID]);
    expect((await get(`/leads/${id}/log?cursor=${cursor}`)).status).toBe(400);
  });

  test("the log of an unknown lead is 404", async () => {
    const res = await get(`/leads/${UNKNOWN_ID}/log`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });
});

describe("the attachment list", () => {
  test("the attachment list shows attached files only, newest first, with the total", async () => {
    const id = await lead();
    const other = await lead("wagner.example");
    const note = await entry(id, at(0));
    const older = await file(id, { entryId: note, createdAt: at(1) });
    const newer = await file(id, {
      entryId: note,
      createdAt: at(3),
      filename: "photo.jpg",
      contentType: "image/jpeg",
    });
    const tieLow = await file(id, {
      entryId: note,
      createdAt: at(2),
      id: "00000000-0000-4000-8000-000000000001",
    });
    const tieHigh = await file(id, {
      entryId: note,
      createdAt: at(2),
      id: "00000000-0000-4000-8000-000000000002",
    });
    await file(id, { state: "pending", createdAt: at(9) });
    await file(id, { entryId: note, state: "deleting", createdAt: at(9) });
    await file(id, { state: "discarded", createdAt: at(9) });
    await file(other, { entryId: await entry(other, at(0)), createdAt: at(9) });

    const first = await get(`/leads/${id}/attachments?limit=3`);
    expect(first.status).toBe(200);
    const page = (await first.json()) as AttachmentPage;
    expect(page.total).toBe(4);
    expect(page.items.map((a) => a.id)).toEqual([newer, tieHigh, tieLow]);
    expect(page.items[0]).toEqual({
      id: newer,
      entryId: note,
      filename: "photo.jpg",
      contentType: "image/jpeg",
      size: 1_000,
      createdAt: at(3).toISOString(),
      preview: "image",
      inline: true,
    });

    const rest = (await (
      await get(`/leads/${id}/attachments?limit=3&cursor=${page.nextCursor}`)
    ).json()) as AttachmentPage;
    expect(rest).toEqual({
      items: [expect.objectContaining({ id: older })],
      nextCursor: null,
      total: 4,
    });
  });

  test("a log cursor is rejected by the attachment list", async () => {
    const id = await lead();
    const cursor = encodeCursor("lead.log", [t.toISOString(), UNKNOWN_ID]);
    expect((await get(`/leads/${id}/attachments?cursor=${cursor}`)).status).toBe(400);
  });

  test("the attachment list of an unknown lead is 404", async () => {
    expect((await get(`/leads/${UNKNOWN_ID}/attachments`)).status).toBe(404);
  });
});

describe("downloading", () => {
  async function attachedFile(filename: string, contentType: string) {
    const id = await lead();
    const fileId = await file(id, { entryId: await entry(id, at(0)), filename, contentType });
    return { companyId: id, fileId, key: objectKey(id, fileId) };
  }

  const redirect = async (fileId: string, query = "") => {
    const res = await get(`/attachments/${fileId}/content${query}`);
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location") ?? "");
    return { res, location, params: Object.fromEntries(location.searchParams) };
  };

  test("the content route redirects an image inline with its own type", async () => {
    const { fileId, key } = await attachedFile("shot.png", "image/png");
    const { location, params } = await redirect(fileId);
    expect(`${location.protocol}//${location.host}${location.pathname}`).toBe(
      `memory://GET/${key}`,
    );
    expect(params).toEqual({
      expiresInSeconds: "60",
      contentType: "image/png",
      disposition: `inline; filename="shot.png"; filename*=UTF-8''shot.png`,
    });
  });

  test("an html file is redirected as an octet-stream attachment", async () => {
    const { fileId } = await attachedFile("page.html", "text/html");
    const { params } = await redirect(fileId);
    expect(params.contentType).toBe("application/octet-stream");
    expect(params.disposition).toBe(`attachment; filename="page.html"; filename*=UTF-8''page.html`);
  });

  test("a text file is served as UTF-8 text inline", async () => {
    const { fileId } = await attachedFile("notes.txt", "Text/Plain; charset=latin1");
    const { params } = await redirect(fileId);
    expect(params.contentType).toBe("text/plain; charset=utf-8");
    expect(params.disposition?.startsWith("inline;")).toBe(true);
  });

  test("download=1 forces attachment", async () => {
    const { fileId } = await attachedFile("shot.png", "image/png");
    const { params } = await redirect(fileId, "?download=1");
    expect(params.contentType).toBe("application/octet-stream");
    expect(params.disposition).toBe(`attachment; filename="shot.png"; filename*=UTF-8''shot.png`);
  });

  test("a name with quotes, a slash and non-ASCII letters is sent as an ASCII fallback plus filename*", async () => {
    const name = `Löman "deal" a/b (v2)'s 😀.pdf`;
    const { fileId } = await attachedFile(name, "application/pdf");
    const { params } = await redirect(fileId);
    expect(params.disposition).toBe(
      `inline; filename="L_man _deal_ a_b (v2)'s _.pdf"; ` +
        `filename*=UTF-8''L%C3%B6man%20%22deal%22%20a%2Fb%20%28v2%29%27s%20%F0%9F%98%80.pdf`,
    );
  });

  test("control characters and backslashes never reach the header", () => {
    expect(contentDisposition("a\r\nSet-Cookie: x=1\\b\u0000\u007f\u0085.txt", false)).toBe(
      `attachment; filename="a__Set-Cookie: x=1_b___.txt"; ` +
        `filename*=UTF-8''a%0D%0ASet-Cookie%3A%20x%3D1%5Cb%00%7F%C2%85.txt`,
    );
  });

  test("a pending or deleting attachment is 404", async () => {
    const id = await lead();
    const note = await entry(id, at(0));
    for (const state of ["pending", "deleting", "discarded"] as const) {
      const fileId = await file(id, { entryId: note, state });
      const res = await get(`/attachments/${fileId}/content`);
      expect({ state, status: res.status, body: await res.json() }).toEqual({
        state,
        status: 404,
        body: { error: "not_found" },
      });
    }
    expect((await get(`/attachments/${UNKNOWN_ID}/content`)).status).toBe(404);
  });

  test("the redirect is not cacheable", async () => {
    const { fileId } = await attachedFile("shot.png", "image/png");
    const { res } = await redirect(fileId);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  test("an upper-case id finds the attachment", async () => {
    const { fileId, key } = await attachedFile("shot.png", "image/png");
    const { location } = await redirect(fileId.toUpperCase());
    expect(location.pathname).toBe(`/${key}`);
  });

  test("without an object store the content route is 503", async () => {
    await start(null);
    const { fileId } = await attachedFile("shot.png", "image/png");
    const res = await get(`/attachments/${fileId}/content`);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "storage_unavailable" });
  });

  test("the content route needs a session", async () => {
    const { fileId } = await attachedFile("shot.png", "image/png");
    const res = await setup.anon.request(`/attachments/${fileId}/content`);
    expect(res.status).toBe(401);
    expect(res.headers.get("location")).toBeNull();
  });
});

describe("logItemsByIds", () => {
  test("logItemsByIds returns the entries and transitions asked for and the entry count, and leaves out missing ids", async () => {
    await start();
    const id = await lead();
    const first = await entry(id, at(1), "First");
    await entry(id, at(2), "Second");
    const moved = await move(id, "contacted", at(3));
    const { items, entryCount } = await logItemsByIds(db, id, [first, moved, UNKNOWN_ID]);
    expect(entryCount).toBe(2);
    expect(items.map(keyOf)).toEqual([`status:${moved}`, `entry:${first}`]);
  });
});

describe("as of", () => {
  test("a lead's detail and log carry the header", async () => {
    await start();
    const id = await lead();
    for (const path of [`/leads/${id}`, `/leads/${id}/log`]) {
      const res = await get(path);
      expect(res.status).toBe(200);
      expect(res.headers.get("x-willy-as-of")).not.toBeNull();
    }
  });
});
