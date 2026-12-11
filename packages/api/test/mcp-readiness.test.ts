import { beforeEach, describe, expect, test } from "bun:test";
import type { LeadStatus } from "@willy/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { companies, evidence, leads, readiness, services } from "../src/db/schema";
import { createMcpToken } from "../src/users/mcp-tokens";
import { testApp } from "./helpers";
import { callTool } from "./mcp-helpers";
import { insertServices, score } from "./readiness-fixtures";

const NOW = new Date("2026-12-03T09:00:00.000Z");
const ref = (id: string) => id.replaceAll("-", "").slice(0, 12);

let setup: Awaited<ReturnType<typeof testApp>>;
let db: Db;
let token: string;
let seq = 0;
let serviceIds: Record<string, string>;

beforeEach(async () => {
  seq = 0;
  setup = await testApp({ now: () => NOW });
  db = setup.db;
  const created = await createMcpToken(db, setup.user.id, "Claude Code", NOW);
  if (created === "name_taken") throw new Error("token name taken");
  token = created.token;
  serviceIds = await insertServices(db, ["audit", "advice"]);
});

const call = (name: string, args: Record<string, unknown>) =>
  callTool(setup.anon, token, name, args);

async function lead(domain: string, status: LeadStatus = "new") {
  seq += 1;
  const id = `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`;
  await db.insert(companies).values({ id, domain, name: `Co ${domain}` });
  await db.insert(leads).values({ companyId: id, status, statusAt: NOW });
  return id;
}

type Card = {
  leadId: string;
  readiness: { service: { slug: string; name: string }; score: number; disqualified: boolean }[];
};
const cards = (body: Record<string, unknown>) => body.leads as Card[];

describe("readiness in the lead tools", () => {
  test("get_ready_leads lists the services and scores of each lead, best first", async () => {
    const id = await lead("acme.example");
    await score(db, setup.user.id, id, { audit: 70, advice: 55 }, NOW);

    const result = await call("get_ready_leads", {});

    expect(result.isError).toBe(false);
    expect(cards(result.body)).toHaveLength(1);
    expect(cards(result.body)[0]?.readiness).toEqual([
      { service: { slug: "audit", name: "Service audit" }, score: 70, disqualified: false },
      { service: { slug: "advice", name: "Service advice" }, score: 55, disqualified: false },
    ]);
  });

  test("cutoff decides which new leads come back", async () => {
    const low = await lead("low.example");
    await score(db, setup.user.id, low, { audit: 30 }, NOW);
    const high = await lead("high.example");
    await score(db, setup.user.id, high, { audit: 80 }, NOW);

    const byDefault = await call("get_ready_leads", {});
    const lowered = await call("get_ready_leads", { cutoff: 20 });
    const strict = await call("get_ready_leads", { cutoff: 90 });
    const invalid = await call("get_ready_leads", { cutoff: 101 });

    expect(cards(byDefault.body).map((c) => c.leadId)).toEqual([high]);
    expect(cards(lowered.body).map((c) => c.leadId)).toEqual([high, low]);
    expect(cards(strict.body)).toEqual([]);
    expect(invalid.isError).toBe(true);
  });

  test("a cursor made at one cutoff is refused at another", async () => {
    for (const [i, s] of [80, 70, 60].entries()) {
      await score(db, setup.user.id, await lead(`l${i}.example`), { audit: s }, NOW);
    }
    const first = await call("get_ready_leads", { limit: 1, cutoff: 50 });
    const cursor = first.body.nextCursor as string;

    const other = await call("get_ready_leads", { limit: 1, cutoff: 20, cursor });
    const same = await call("get_ready_leads", { limit: 1, cutoff: 50, cursor });

    expect(other.body.error).toBe("bad_cursor");
    expect(same.isError).toBe(false);
  });

  test("get_lead_brief carries the lead's readiness, empty when it has none", async () => {
    const scored = await lead("scored.example");
    await score(db, setup.user.id, scored, { audit: 65 }, NOW);
    const plain = await lead("plain.example", "ready");

    const result = await call("get_lead_brief", { leadIds: [scored, plain] });

    const [a, b] = cards(result.body);
    expect(a?.readiness.map((r) => [r.service.slug, r.score])).toEqual([["audit", 65]]);
    expect(b?.readiness).toEqual([]);
  });
});

describe("get_full fits and research", () => {
  const finding = async (companyId: string, kind: string, value: object, flagged = false) => {
    const [row] = await db
      .insert(evidence)
      .values({
        entityType: "company",
        entityId: companyId,
        kind,
        value: value as never,
        sourceUrl: `https://acme.example/${kind}`,
        sourceQuote: "40 people",
        seenAt: NOW,
        sourceKind: "step",
        flagged,
      })
      .returning({ id: evidence.id });
    return row?.id as string;
  };

  test("fits carry the score, the reason, each rationale's cited sources and a rating per target signal named by its text; research carries the brief", async () => {
    const id = await lead("acme.example");
    const team = await finding(id, "wikidata.team_size", { count: 40 });
    const post = await finding(id, "posts.item", { title: "Hiring" }, true);
    const brief = {
      markdown: "# Acme\nA team of 40.",
      sources: [{ n: 1, url: "https://a", title: "t", quote: "q" }],
    };
    await finding(id, "research.brief", brief);
    await db.insert(readiness).values({
      companyId: id,
      serviceId: serviceIds.audit as string,
      score: 80,
      disqualified: false,
      nodeId: "ready",
      createdAt: NOW,
      detail: {
        pipeline: { id: "00000000-0000-4000-8000-0000000000aa", name: "Fit", version: 1 },
        weights: { fit: 0.7, rules: 0.3 },
        fitScore: 80,
        rulePoints: 0,
        hits: [],
        fit: {
          service: "audit",
          url: "https://acme.example",
          rationale: [{ text: "A team of 40", citations: [ref(team), ref(post)] }],
          disqualifiers: [],
          ratings: {
            t1: { evidence: "strong", citations: [ref(team)] },
            t2: { evidence: "none", citations: [] },
          },
        },
        citations: [
          { ref: ref(team), evidenceId: team },
          { ref: ref(post), evidenceId: post },
        ],
        service: { targetSignals: ["Runs Kubernetes", "Hiring SREs"], disqualifiers: [] },
      },
    });

    const result = await call("get_full", { leadId: id, fields: ["fits", "research"] });

    expect(result.isError).toBe(false);
    const body = result.body as {
      fits: {
        service: { slug: string };
        score: number;
        disqualified: boolean;
        reasons: string[];
        ratings: { target: string; evidence: string; sources: { kind: string }[] }[];
        rationale: { text: string; sources: Record<string, unknown>[] }[];
      }[];
      research: { markdown: string; sources: unknown[] } | null;
    };
    expect(body.fits).toHaveLength(1);
    const [audit] = body.fits;
    expect(audit).toMatchObject({
      service: { slug: "audit" },
      score: 80,
      disqualified: false,
      reasons: [],
    });
    expect(audit?.rationale).toEqual([
      {
        text: "A team of 40",
        sources: [
          {
            kind: "wikidata.team_size",
            url: "https://acme.example/wikidata.team_size",
            quote: "40 people",
            flagged: false,
          },
          {
            kind: "posts.item",
            url: "https://acme.example/posts.item",
            quote: "40 people",
            flagged: true,
          },
        ],
      },
    ]);
    expect(audit?.ratings.map((r) => [r.target, r.evidence, r.sources.map((s) => s.kind)])).toEqual(
      [
        ["Runs Kubernetes", "strong", ["wikidata.team_size"]],
        ["Hiring SREs", "none", []],
      ],
    );
    expect(body.research).toMatchObject(brief);
  });

  test("research written without a web search says so", async () => {
    const id = await lead("acme.example");
    await finding(id, "research.brief", { markdown: "# Acme", sources: [], searched: false });
    const result = await call("get_full", { leadId: id, fields: ["research"] });
    expect((result.body as { research: unknown }).research).toMatchObject({
      markdown: "# Acme",
      note: "Written without web search, from the pages willy read.",
    });
  });

  test("an activated service's targets cannot be reordered, so a fit's ratings keep their labels", async () => {
    const send = (method: string, path: string, body: unknown) =>
      setup.app.request(path, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    await db
      .update(services)
      .set({ active: false, targetSignals: ["Runs Kubernetes", "Hiring SREs"] })
      .where(eq(services.slug, "audit"));
    expect((await send("POST", "/services/audit/state", { to: "active" })).status).toBe(200);
    const id = await lead("acme.example");
    const team = await finding(id, "wikidata.team_size", { count: 40 });
    await db.insert(readiness).values({
      companyId: id,
      serviceId: serviceIds.audit as string,
      score: 50,
      disqualified: false,
      nodeId: "ready",
      createdAt: NOW,
      detail: {
        pipeline: { id: "00000000-0000-4000-8000-0000000000aa", name: "Fit", version: 1 },
        weights: { fit: 0.8, rules: 0.2 },
        fitScore: 50,
        rulePoints: 0,
        hits: [],
        fit: {
          service: "audit",
          url: "https://acme.example",
          rationale: [],
          disqualifiers: [],
          ratings: {
            t1: { evidence: "strong", citations: [ref(team)] },
            t2: { evidence: "none", citations: [] },
          },
        },
        citations: [{ ref: ref(team), evidenceId: team }],
        service: { targetSignals: ["Runs Kubernetes", "Hiring SREs"], disqualifiers: [] },
      },
    });
    const labels = async () => {
      const result = await call("get_full", { leadId: id, fields: ["fits"] });
      const body = result.body as { fits: { ratings: { target: string; evidence: string }[] }[] };
      return body.fits[0]?.ratings.map((r) => [r.target, r.evidence]);
    };
    const before = await labels();

    const [row] = await db.select().from(services).where(eq(services.slug, "audit"));
    const reorder = await send("PATCH", "/services/audit", {
      targetSignals: ["Hiring SREs", "Runs Kubernetes"],
      basedOn: row?.updatedAt.toISOString(),
    });

    expect(reorder.status).toBe(409);
    expect(before).toEqual([
      ["Runs Kubernetes", "strong"],
      ["Hiring SREs", "none"],
    ]);
    expect(await labels()).toEqual(before);
  });

  test("a company with no readiness and no brief has empty fits and null research", async () => {
    const id = await lead("bare.example");

    const result = await call("get_full", { leadId: id, fields: ["fits", "research"] });

    expect(result.isError).toBe(false);
    expect(result.body.fits).toEqual([]);
    expect(result.body.research).toBeNull();
  });
});
