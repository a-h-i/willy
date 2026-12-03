import { beforeEach, describe, expect, test } from "bun:test";
import {
  EMBED_MODEL,
  EmbedStatusSchema,
  embedCapability,
  IndustryAnchorViewSchema,
} from "@willy/shared";
import { eq } from "drizzle-orm";
import { companies, companyIndustries, industryAnchors, services } from "../src/db/schema";
import { closeSession } from "../src/workers/sessions";
import { createWorkerToken } from "../src/workers/tokens";
import { heldTransaction, lockWaits, sessionFor, testApp } from "./helpers";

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

describe("embedding status", () => {
  test("counts queued embed jobs and the live sessions offering the model", async () => {
    await created("Logistics");
    const status = async () =>
      EmbedStatusSchema.parse(await (await send("GET", "/industries/status")).json());
    expect(await status()).toEqual({ queuedEmbeds: 1, offeredBy: 0 });

    const workerId = (await createWorkerToken(ctx.db, "w1")).id;
    await sessionFor(ctx.db, workerId, ["net"], { now: t });
    const ended = await sessionFor(ctx.db, workerId, [embedCapability(EMBED_MODEL)], { now: t });
    await closeSession(ctx.db, workerId, ended.id, t);
    expect(await status()).toEqual({ queuedEmbeds: 1, offeredBy: 0 });

    await sessionFor(ctx.db, workerId, [embedCapability(EMBED_MODEL)], { now: t });
    expect(await status()).toEqual({ queuedEmbeds: 1, offeredBy: 1 });
  });
});

describe("archiving an anchor rules name", () => {
  const rule = (key: string, id: string, label: string) => ({
    id,
    label,
    kind: "fact" as const,
    expr: `company.teamSize < 50 && "${key}" in company.industries`,
    effect: { points: 10 },
  });

  async function addService(slug: string, rules: ReturnType<typeof rule>[]) {
    await ctx.db.insert(services).values({
      slug,
      name: `Service ${slug}`,
      pitch: "",
      priceNotes: "",
      targetSignals: [],
      disqualifiers: [],
      priorityWeight: 0.5,
      active: false,
      rules,
      llmThreshold: 25,
    });
  }

  test("archiving an anchor a draft service's rule names is refused and lists the rule", async () => {
    const logistics = await created("Logistics");
    await addService("freight", [
      rule("retail", "shops", "Sells in shops"),
      rule("logistics", "moves", "Moves goods"),
    ]);
    await addService("audit", [rule("logistics", "audit", "Audits fleets")]);

    const res = await send("POST", `/industries/${logistics.id}/archive`);

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "anchor_in_use",
      rules: [
        { service: "Service audit", rule: "Audits fleets" },
        { service: "Service freight", rule: "Moves goods" },
      ],
    });
    const [row] = await ctx.db
      .select()
      .from(industryAnchors)
      .where(eq(industryAnchors.id, logistics.id));
    expect(row?.archivedAt).toBeNull();
  });

  test("an archived key in either list form blocks the archive", async () => {
    const logistics = await created("Logistics");
    const retail = await created("Retail");
    await addService("freight", [
      {
        ...rule("x", "inside", "Any of two"),
        expr: 'company.industries.exists(x, x in ["logistics", "mining"])',
      },
    ]);
    await addService("shops", [
      {
        ...rule("x", "outside", "Either"),
        expr: '["retail", "mining"].exists(k, k in company.industries)',
      },
    ]);

    const inside = await send("POST", `/industries/${logistics.id}/archive`);
    const outside = await send("POST", `/industries/${retail.id}/archive`);

    expect(inside.status).toBe(409);
    expect(await inside.json()).toEqual({
      error: "anchor_in_use",
      rules: [{ service: "Service freight", rule: "Any of two" }],
    });
    expect(outside.status).toBe(409);
    expect(await outside.json()).toEqual({
      error: "anchor_in_use",
      rules: [{ service: "Service shops", rule: "Either" }],
    });
  });

  test("an archive waiting on a rule save is refused once the save commits", async () => {
    const logistics = await created("Logistics");
    const save = await heldTransaction(ctx.db, async (tx) => {
      await tx
        .select()
        .from(industryAnchors)
        .where(eq(industryAnchors.key, "logistics"))
        .for("share");
      await tx.insert(services).values({
        slug: "freight",
        name: "Freight",
        pitch: "",
        priceNotes: "",
        targetSignals: [],
        disqualifiers: [],
        priorityWeight: 0.5,
        active: false,
        rules: [rule("logistics", "moves", "Moves goods")],
        llmThreshold: 25,
      });
    });

    try {
      const archive = Promise.resolve(send("POST", `/industries/${logistics.id}/archive`));
      await lockWaits(ctx.db, 1, archive);
      save.release();
      await save.done;

      const res = await archive;
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: "anchor_in_use",
        rules: [{ service: "Freight", rule: "Moves goods" }],
      });
    } finally {
      save.release();
    }
  });
});
