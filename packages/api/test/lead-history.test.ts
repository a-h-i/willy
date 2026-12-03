import { beforeEach, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { LeadDetail, LeadStatus, LifecycleSegment, LogPage, Transition } from "@willy/shared";
import { asc, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import {
  companies,
  leads,
  leadTransitionServices,
  leadTransitions,
  services,
  users,
} from "../src/db/schema";
import { lifecycleSegments } from "../src/leads/history";
import { resetDb, testApp } from "./helpers";

type Setup = Awaited<ReturnType<typeof testApp>>;
type App = Setup["app"];

const NOW = new Date("2026-12-01T10:00:00Z");
const DAY = 86_400_000;
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);
let app: App;
let db: Db;
let linda: Setup["user"];

const get = (path: string) => app.request(path);
const statusItems = (page: LogPage): Transition[] =>
  page.items.flatMap((i) => (i.kind === "status" ? [i.transition] : []));
const json = async <T>(path: string) => (await get(path)).json() as Promise<T>;

async function company(status: LeadStatus = "new", statusAt: Date = NOW) {
  const [row] = await db
    .insert(companies)
    .values({ domain: `salesman-${crypto.randomUUID()}.example`, name: "Loman & Sons" })
    .returning({ id: companies.id });
  const id = row?.id as string;
  await db.insert(leads).values({ companyId: id, status, statusAt });
  return id;
}

async function move(
  companyId: string,
  from: LeadStatus | null,
  to: LeadStatus,
  at: Date,
  extra: {
    id?: string;
    actor?: "user" | "willy";
    userId?: string;
    reason?: string;
    reset?: boolean;
    services?: { id: string; name: string }[];
  } = {},
) {
  const [row] = await db
    .insert(leadTransitions)
    .values({
      id: extra.id,
      companyId,
      fromStatus: from,
      toStatus: to,
      actor: extra.actor ?? "user",
      userId: extra.userId ?? null,
      reason: extra.reason ?? null,
      reset: extra.reset ?? false,
      verdict: to === "new" && extra.actor === "willy" ? "below_cutoff" : null,
      at,
    })
    .returning({ id: leadTransitions.id });
  for (const s of extra.services ?? []) {
    await db.insert(leadTransitionServices).values({
      transitionId: row?.id as string,
      serviceId: s.id,
      serviceName: s.name,
    });
  }
  return row?.id as string;
}

async function service(slug: string, name: string) {
  const [row] = await db
    .insert(services)
    .values({ slug, name, pitch: "p", rules: [], llmThreshold: 25 })
    .returning({ id: services.id });
  return { id: row?.id as string, name };
}

beforeEach(async () => {
  ({ app, db, user: linda } = await testApp({ now: () => NOW }));
});

describe("status items in the log", () => {
  test("a service deleted since the move shows with a null slug", async () => {
    const id = await company("contacted", ago(1));
    await move(id, "ready", "contacted", ago(1), {
      services: [{ id: crypto.randomUUID(), name: "Retired" }],
    });
    expect(statusItems(await json<LogPage>(`/leads/${id}/log`))[0]?.services).toEqual([
      { slug: null, name: "Retired" },
    ]);
  });

  test("a user's row names its user; a user row without one and willy's rows have no by", async () => {
    const id = await company("talking", ago(1));
    await move(id, null, "new", ago(10), { actor: "willy" });
    await move(id, "new", "contacted", ago(5));
    await move(id, "contacted", "talking", ago(1), { userId: linda.id });

    const page = statusItems(await json<LogPage>(`/leads/${id}/log`));
    expect(page.map((t) => [t.to, t.by])).toEqual([
      ["talking", { id: linda.id, name: "Linda Loman" }],
      ["contacted", null],
      ["new", null],
    ]);
  });

  test("a reset shows as reset in the log; other user moves do not", async () => {
    const id = await company("new", ago(1));
    await move(id, "new", "contacted", ago(5), { userId: linda.id });
    await move(id, "contacted", "new", ago(1), { userId: linda.id, reset: true });

    const page = statusItems(await json<LogPage>(`/leads/${id}/log`));
    expect(page.map((t) => [t.to, t.reset])).toEqual([
      ["new", true],
      ["contacted", false],
    ]);
  });
});

/** Runs the statement of the transition_user migration that hands earlier user moves to the first user. */
async function runAdoption() {
  const dir = join(import.meta.dir, "../drizzle");
  const file = readdirSync(dir).find((f) => f.endsWith("_transition_user.sql"));
  if (!file) throw new Error("migration file missing");
  const text = await Bun.file(join(dir, file)).text();
  const statements = text.split("--> statement-breakpoint").filter((s) => /^\s*UPDATE/i.test(s));
  if (statements.length !== 1) throw new Error("adoption statement missing");
  await db.execute(sql.raw(statements[0] as string));
}

const authors = async (companyId: string) =>
  (
    await db
      .select({ to: leadTransitions.toStatus, userId: leadTransitions.userId })
      .from(leadTransitions)
      .where(sql`${leadTransitions.companyId} = ${companyId}`)
      .orderBy(asc(leadTransitions.at))
  ).map((r) => [r.to, r.userId]);

describe("transition_user migration", () => {
  test("the migration gives earlier user moves to the first user when one exists", async () => {
    const [biff] = await db
      .insert(users)
      .values({
        name: "Biff Loman",
        email: "biff@loman.example",
        passwordHash: "x",
        createdAt: new Date("2026-01-01T00:00:00Z"),
      })
      .returning({ id: users.id });
    const id = await company("talking", ago(1));
    await move(id, null, "new", ago(10), { actor: "willy" });
    await move(id, "new", "ready", ago(9), { actor: "willy" });
    await move(id, "ready", "contacted", ago(5));
    await move(id, "contacted", "talking", ago(1), { userId: linda.id });

    await runAdoption();

    expect(await authors(id)).toEqual([
      ["new", null],
      ["ready", null],
      ["contacted", biff?.id ?? null],
      ["talking", linda.id],
    ]);
  });

  test("the migration changes nothing while there are no users", async () => {
    await resetDb(db);
    const id = await company("contacted", ago(1));
    await move(id, null, "new", ago(10), { actor: "willy" });
    await move(id, "new", "contacted", ago(5));

    await runAdoption();

    expect(await authors(id)).toEqual([
      ["new", null],
      ["contacted", null],
    ]);
  });
});

describe("lifecycle", () => {
  test("lifecycle sums days per state over repeated visits, in order of first arrival, and marks the current one", async () => {
    const id = await company("contacted", ago(2));
    await move(id, null, "new", ago(12));
    await move(id, "new", "ready", ago(9));
    await move(id, "ready", "contacted", ago(7));
    await move(id, "contacted", "replied", ago(3));
    await move(id, "replied", "contacted", ago(2));
    const expected: LifecycleSegment[] = [
      { status: "new", days: 3, current: false },
      { status: "ready", days: 2, current: false },
      { status: "contacted", days: 6, current: true },
      { status: "replied", days: 1, current: false },
    ];
    expect(await lifecycleSegments(db, id, NOW)).toEqual(expected);
    expect((await json<LeadDetail>(`/leads/${id}`)).lifecycle).toEqual(expected);
  });

  test("days are floored once over the sum of the visits", async () => {
    const id = await company("contacted", ago(1.6));
    await move(id, null, "new", ago(5));
    await move(id, "new", "contacted", ago(4));
    await move(id, "contacted", "replied", ago(2.5));
    await move(id, "replied", "contacted", ago(1.6));
    expect(await lifecycleSegments(db, id, NOW)).toEqual([
      { status: "new", days: 1, current: false },
      { status: "contacted", days: 3, current: true },
      { status: "replied", days: 0, current: false },
    ]);
  });

  test("the current segment is the lead's stored status when history rows share an instant", async () => {
    const id = await company("ready", ago(2));
    await move(id, null, "new", ago(2), { id: "00000000-0000-4000-8000-000000000002" });
    await move(id, "new", "ready", ago(2), { id: "00000000-0000-4000-8000-000000000001" });
    const current = (await lifecycleSegments(db, id, NOW)).filter((s) => s.current);
    expect(current.map((s) => s.status)).toEqual(["ready"]);
  });

  test("a lead with no history has no segments", async () => {
    expect(await lifecycleSegments(db, await company(), NOW)).toEqual([]);
  });
});

describe("detail", () => {
  test("detail carries probablyCold, the threshold and the pitched services", async () => {
    const id = await company("contacted", ago(22));
    const audit = await service("audit", "Audit");
    const web = await service("web", "Web");
    await move(id, "ready", "contacted", ago(30), { services: [web] });
    await move(id, "contacted", "contacted", ago(22), { services: [audit, web] });
    const detail = await json<LeadDetail>(`/leads/${id}`);
    expect(detail.probablyCold).toBe(true);
    expect(detail.probablyColdDays).toBe(21);
    expect(detail.pitched).toEqual([
      { slug: "audit", name: "Audit" },
      { slug: "web", name: "Web" },
    ]);

    const fresh = await company("contacted", ago(20));
    expect((await json<LeadDetail>(`/leads/${fresh}`)).probablyCold).toBe(false);
    expect((await json<LeadDetail>(`/leads/${fresh}`)).pitched).toEqual([]);
  });

  test("a won lead is never probably cold", async () => {
    const id = await company("won", ago(90));
    expect((await json<LeadDetail>(`/leads/${id}`)).probablyCold).toBe(false);
  });
});
