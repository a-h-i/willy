import { beforeEach, describe, expect, test } from "bun:test";
import { IndustryAnchorViewSchema } from "@willy/shared";
import { companies, companyIndustries } from "../src/db/schema";
import { testApp } from "./helpers";

let ctx: Awaited<ReturnType<typeof testApp>>;
const t = new Date("2026-12-03T10:00:00.000Z");

const send = (method: string, path: string, body?: unknown) =>
  ctx.app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

async function created(label: string, description = `${label} companies`) {
  const res = await send("POST", "/industries", { label, description });
  expect(res.status).toBe(201);
  return IndustryAnchorViewSchema.parse(await res.json());
}

beforeEach(async () => {
  ctx = await testApp({ now: () => t });
});

describe("industry anchor routes", () => {
  test("create, edit, archive and un-archive answer with the anchor", async () => {
    const anchor = await created("  Logistics ", "Moving goods");
    expect(anchor).toEqual({
      id: anchor.id,
      key: "logistics",
      label: "Logistics",
      description: "Moving goods",
      archivedAt: null,
      companies: 0,
    });

    const edited = await send("PUT", `/industries/${anchor.id}`, {
      label: "Freight",
      description: "Moving goods by road",
    });
    expect(edited.status).toBe(200);
    expect(await edited.json()).toEqual({
      ...anchor,
      label: "Freight",
      description: "Moving goods by road",
    });

    const archived = await send("POST", `/industries/${anchor.id}/archive`);
    expect(archived.status).toBe(200);
    expect(await archived.json()).toMatchObject({ id: anchor.id, archivedAt: t.toISOString() });

    const unarchived = await send("POST", `/industries/${anchor.id}/unarchive`);
    expect(unarchived.status).toBe(200);
    expect(await unarchived.json()).toMatchObject({ id: anchor.id, archivedAt: null });

    const missing = crypto.randomUUID();
    for (const [method, path, body] of [
      ["PUT", `/industries/${missing}`, { label: "x", description: "y" }],
      ["POST", `/industries/${missing}/archive`, undefined],
      ["POST", `/industries/${missing}/unarchive`, undefined],
    ] as const) {
      const res = await send(method, path, body);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "not_found" });
    }
  });

  test("the key is not editable", async () => {
    const anchor = await created("Logistics");

    const res = await send("PUT", `/industries/${anchor.id}`, {
      key: "shipping",
      label: "Shipping",
      description: "Moving goods",
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ key: "logistics", label: "Shipping" });
  });

  test("a 61-char label is invalid naming label", async () => {
    const res = await send("POST", "/industries", { label: "L".repeat(61), description: "d" });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; issues: { path: string[] }[] };
    expect(body.error).toBe("invalid_request");
    expect(body.issues.map((i) => i.path)).toEqual([["label"]]);
  });

  test("the list counts companies per tag", async () => {
    const logistics = await created("Logistics");
    const retail = await created("Retail");
    const archived = await created("Mining");
    await send("POST", `/industries/${archived.id}/archive`);
    const firms = await ctx.db
      .insert(companies)
      .values([
        { domain: "loman.example", name: "Loman" },
        { domain: "wagner.example", name: "Wagner" },
      ])
      .returning();
    await ctx.db
      .insert(companyIndustries)
      .values(firms.map((f) => ({ companyId: f.id, anchorId: logistics.id, score: 0.5 })));
    const [loman] = firms;
    if (!loman) throw new Error("no company");
    await ctx.db
      .insert(companyIndustries)
      .values({ companyId: loman.id, anchorId: retail.id, score: 0.6 });

    const res = await ctx.app.request("/industries");

    expect(res.status).toBe(200);
    const counts = (
      (await res.json()) as { key: string; companies: number; archivedAt: string | null }[]
    ).map((a) => [a.key, a.companies, a.archivedAt]);
    expect(counts).toEqual([
      ["logistics", 2, null],
      ["retail", 1, null],
      ["mining", 0, t.toISOString()],
    ]);
  });
});
