import { beforeEach, describe, expect, test } from "bun:test";
import type { LeadCardPage, LeadDetail, Transition } from "@willy/shared";
import type { Db } from "../src/db/client";
import { companies, jobs, services } from "../src/db/schema";
import { ensureLead } from "../src/leads/lifecycle";
import { ACTIVATED, testApp } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

const NOW = new Date("2026-12-01T10:00:00Z");
let app: App;
let db: Db;

const send = (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const get = async <T>(path: string) => (await (await send("GET", path)).json()) as T;

async function service(slug: string) {
  const [row] = await db
    .insert(services)
    .values({ slug, name: `Service ${slug}`, pitch: "pitch", priorityWeight: 1, ...ACTIVATED })
    .returning({ id: services.id });
  return row?.id as string;
}

async function company(domain: string) {
  const [row] = await db.insert(companies).values({ domain, name: domain }).returning();
  if (!row) throw new Error("company not created");
  await db.transaction((tx) => ensureLead(tx, row.id, NOW));
  return row;
}

beforeEach(async () => {
  ({ app, db } = await testApp({ now: () => NOW }));
});

describe("lead routes", () => {
  test("lead detail returns 404 for an unknown company", async () => {
    expect((await send("GET", `/leads/${crypto.randomUUID()}`)).status).toBe(404);
    const good = await company("good.example");
    const detail = await get<LeadDetail>(`/leads/${good.id}`);
    expect(detail.company.domain).toBe("good.example");
  });

  test("lead detail carries the status time and whether a user acted", async () => {
    const c = await company("loman.example");
    expect(await get<LeadDetail>(`/leads/${c.id}`)).toMatchObject({
      status: "new",
      statusAt: NOW.toISOString(),
      userActed: false,
    });
    await send("POST", `/leads/${c.id}/transitions`, { to: "do_not_contact" });
    expect(await get<LeadDetail>(`/leads/${c.id}`)).toMatchObject({
      status: "do_not_contact",
      userActed: true,
    });
  });

  test("the lead view and its board card say whether it is a prospect", async () => {
    await service("web");
    const c = await company("loman.example");
    expect((await get<LeadDetail>(`/leads/${c.id}`)).prospect).toBe(true);
    await send("POST", `/leads/${c.id}/transitions`, { to: "contacted", services: ["web"] });
    expect((await get<LeadDetail>(`/leads/${c.id}`)).prospect).toBe(false);
    const contacted = await get<LeadCardPage>("/leads/contacted");
    expect(contacted.items.map((card) => [card.companyId, card.prospect])).toEqual([[c.id, false]]);
    await send("POST", `/leads/${c.id}/transitions`, { to: "ready" });
    const ready = await get<LeadCardPage>("/leads/ready");
    expect(ready.items.map((card) => [card.companyId, card.prospect])).toEqual([[c.id, true]]);
  });

  test("the transition route ignores a reset field in its body", async () => {
    await service("web");
    const c = await company("loman.example");
    await send("POST", `/leads/${c.id}/transitions`, { to: "contacted", services: ["web"] });
    const res = await send("POST", `/leads/${c.id}/transitions`, { to: "cold", reset: true });
    expect(res.status).toBe(201);
    expect(((await res.json()) as Transition).reset).toBe(false);
    expect((await get<LeadDetail>(`/leads/${c.id}`)).prospect).toBe(false);
    expect(await db.select().from(jobs)).toEqual([]);
  });

  test("every move of a contacted lead back to ready through the route is a reset", async () => {
    await service("web");
    const c = await company("loman.example");
    await send("POST", `/leads/${c.id}/transitions`, { to: "contacted", services: ["web"] });
    for (const body of [{ to: "ready" }, { to: "ready", reset: false }]) {
      const res = await send("POST", `/leads/${c.id}/transitions`, {
        ...body,
        expectedFrom: "contacted",
      });
      expect(res.status).toBe(201);
      expect((await res.json()) as Transition).toMatchObject({ to: "ready", reset: true });
      expect(await get<LeadDetail>(`/leads/${c.id}`)).toMatchObject({
        status: "ready",
        prospect: true,
      });
      await send("POST", `/leads/${c.id}/transitions`, { to: "contacted", services: ["web"] });
    }
  });
});
