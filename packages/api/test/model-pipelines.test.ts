import { beforeEach, describe, expect, test } from "bun:test";
import type { ContactsView } from "@willy/shared";
import { compileJsonSchema, type JsonSchema } from "@willy/shared/engine";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { companies, evidence, readiness, runs, services } from "../src/db/schema";
import { seedPipelines } from "../src/engine/seed";
import { latestReadiness } from "../src/leads/readiness";
import { fitSeed, PIPELINE_SEEDS, researchSeed } from "../src/pipelines/seeds";
import { seedServices } from "../src/services/seed";
import { createWorkerToken } from "../src/workers/tokens";
import { findingResult } from "./engine-fixtures";
import { testApp, workerApi } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];
type Answer = ReturnType<typeof findingResult>;

const READER = "llm:ollama:qwen3:14b";
const LARGE_READER = "llm:ollama:qwen3:32b";
/** A reader model no research node lists: a worker offering only it fits but never researches. */
const REMOTE_READER = "llm:anthropic:claude-sonnet-5-5";
const SEARCHER = "llm:anthropic:claude-sonnet-5-5:search";
const TOOLS = [
  "enrich.dns",
  "enrich.http",
  "enrich.pages",
  "enrich.subdomains",
  "enrich.jobs",
  "enrich.status",
  "facts.wikidata",
  "enrich.github",
  "posts.feeds",
  "posts.hn",
  "web.search",
  "site.pages",
];
const ACME = "https://acme.example/";

let app: App;
let db: Db;
let token: string;
const NOW = new Date("2026-12-01T10:00:00.000Z");
let clock: Date;

async function seed(db: Db) {
  await seedServices(db);
  const active = await db
    .select({ slug: services.slug, name: services.name, pitch: services.pitch })
    .from(services)
    .where(eq(services.active, true));
  await seedPipelines(db, [...PIPELINE_SEEDS, researchSeed(active), fitSeed(active)]);
}

beforeEach(async () => {
  clock = NOW;
  ({ app, db } = await testApp({ now: () => clock }));
  await seed(db);
  token = (await createWorkerToken(db, "w")).token;
});

const send = (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

interface Job {
  nodeId: string;
  call: {
    kind: string;
    tool?: string;
    input?: unknown;
    prompt?: string;
    system?: string;
    connectors?: string[];
    findingMap?: { kind: string; fromPrompt?: boolean }[];
  };
}

/** Claims and completes every queued job: a tool with `tools[tool]`, a model call with `models[node id]`; nothing found when absent. */
async function drain(
  answers: { tools?: Record<string, Answer>; models?: Record<string, Answer> } = {},
  capabilities: string[] = [...TOOLS.map((t) => `tool:${t}`), READER, SEARCHER],
) {
  const api = workerApi(app, token, { capabilities: capabilities as never });
  const done: Job[] = [];
  for (;;) {
    const jobs = (await (await api.claim(20)).json()) as {
      id: string;
      leaseToken: string;
      payload: Job;
    }[];
    if (jobs.length === 0) return done;
    for (const job of jobs) {
      const { call, nodeId } = job.payload;
      done.push({ call, nodeId });
      const answer =
        (call.kind === "tool" ? answers.tools?.[call.tool ?? ""] : answers.models?.[nodeId]) ??
        ({ findings: [] } as Answer);
      expect((await api.complete(job.id, job.leaseToken, answer)).status).toBe(204);
    }
  }
}

const addCompany = async (domain = "acme.example") => {
  const res = await send("POST", "/manual/companies", { domain });
  expect(res.status).toBe(201);
  const [company] = await db.select().from(companies).where(eq(companies.domain, domain));
  if (!company) throw new Error("no company");
  return company;
};

const finding = (kind: string, value: unknown, url = ACME) =>
  findingResult(kind, value, url).findings;

const viewOf = async (companyId: string) =>
  (
    (await (await send("GET", `/entities/company/${companyId}/view`)).json()) as {
      findings: Record<string, { value: unknown; source: { url: string } }>;
    }
  ).findings;

const SEARCH_DOC = "Acme employs 42 people across Europe.";
const PAGE_TEXT = "Ada Lovelace founded Acme and leads the team.";

const answers = () => ({
  tools: {
    "enrich.http": findingResult("site.final_url", ACME),
    "enrich.pages": {
      findings: [
        ...finding("site.links", { careers: [], github: [], status: [] }),
        ...finding("site.pages", {
          items: [{ kind: "team", url: `${ACME}team`, title: null, text: PAGE_TEXT }],
        }),
      ],
    },
    "web.search": {
      findings: finding("search.results", {
        query: "q",
        provider: "tavily",
        items: [
          { url: "https://news.example/acme", title: "Acme", snippet: "s", text: SEARCH_DOC },
        ],
      }),
    },
    "site.pages": {
      findings: finding("site.pages", {
        items: [{ kind: "team", url: `${ACME}team`, title: null, text: PAGE_TEXT }],
      }),
    },
  },
  models: {
    read_search: {
      findings: finding("search_read.team_size", { count: 42 }, "https://news.example/acme"),
    },
    read_pages: {
      findings: finding(
        "pages_read.leaders",
        { items: [{ name: "Ada Lovelace", role: "founder" }] },
        `${ACME}team`,
      ),
    },
    research: {
      findings: finding(
        "research.brief",
        {
          markdown: "## Company\nAcme.",
          sources: [{ n: 1, url: "https://news.example/acme", title: "Acme", quote: SEARCH_DOC }],
        },
        "https://news.example/acme",
      ),
    },
    traits: {
      findings: finding(
        "research.traits",
        {
          items: [
            {
              trait: "stage",
              value: "seed",
              reason: "Raised a seed.",
              url: "https://news.example/acme",
            },
          ],
        },
        "https://news.example/acme",
      ),
    },
  },
});

/** The runs of the named pipeline on the company. */
const runsOf = async (name: string, companyId: string) => {
  const list = (await (await send("GET", "/pipelines")).json()) as { id: string; name: string }[];
  const pipelineId = list.find((p) => p.name === name)?.id ?? "";
  const rows = await db
    .select({ entityId: runs.entityId, state: runs.state, reason: runs.reason })
    .from(runs)
    .where(eq(runs.pipelineId, pipelineId));
  return rows.filter((r) => r.entityId === companyId);
};

const enter = async (companyId: string, kind: string, value: unknown) => {
  const res = await send("POST", `/entities/company/${companyId}/evidence`, {
    kind,
    value,
    source: { url: ACME },
  });
  expect(res.status).toBe(201);
};

/** The slugs of the active services. */
const activeSlugs = async () =>
  (await db.select({ slug: services.slug }).from(services).where(eq(services.active, true))).map(
    (s) => s.slug,
  );

/** One fit answer per service, each with the given score. */
const fitAnswersFor = (slugs: string[], score: number) =>
  Object.fromEntries(
    slugs.map((slug) => [
      `fit-${slug}`,
      {
        findings: finding(
          "fit",
          {
            service: slug,
            url: "https://acme.example",
            rationale: [{ text: "Small team", citations: [] }],
            disqualifiers: [],
            score,
          },
          "https://acme.example",
        ),
      },
    ]),
  );

describe("model pipelines", () => {
  test("the five pipelines exist once, their crons are off, and a second seeding changes nothing", async () => {
    const list = async () =>
      (await (await send("GET", "/pipelines")).json()) as { id: string; name: string }[];
    const before = await list();
    expect(before).toHaveLength(18);
    expect(before.map((p) => p.name)).toEqual(
      expect.arrayContaining([
        "Facts from search and pages",
        "Contacts from leaders",
        "Research refresh",
        "Refit when research is newer",
        "Research and traits",
        "Fit and readiness",
      ]),
    );
    const refresh = before.find((p) => p.name === "Research refresh");
    const detail = (await (await send("GET", `/pipelines/${refresh?.id}`)).json()) as {
      doc: { nodes: { type: string; config: { enabled?: boolean } }[] };
    };
    expect(detail.doc.nodes.find((n) => n.type === "cron")?.config.enabled).toBe(false);
    await seed(db);
    expect((await list()).map((p) => p.id).sort()).toEqual(before.map((p) => p.id).sort());
  });

  test("the facts readers' schema refuses an out-of-bounds answer", async () => {
    const list = (await (await send("GET", "/pipelines")).json()) as { id: string; name: string }[];
    const facts = list.find((p) => p.name === "Facts from search and pages");
    const detail = (await (await send("GET", `/pipelines/${facts?.id}`)).json()) as {
      doc: { nodes: { id: string; config: { outputSchema?: JsonSchema } }[] };
    };
    for (const id of ["read_search", "read_pages"]) {
      const outputSchema = detail.doc.nodes.find((n) => n.id === id)?.config.outputSchema;
      if (!outputSchema) throw new Error(`no schema on ${id}`);
      const compiled = compileJsonSchema(outputSchema);
      if (!compiled.ok) throw new Error(compiled.error);
      const fact = (value: unknown) => [{ value, url: ACME, quote: "the company has five staff" }];
      const answer = (over: Record<string, unknown>) => ({
        team_size: fact({ count: 5 }),
        headquarters: [],
        founded: fact({ year: 2020 }),
        leaders: [],
        industries: [],
        ...over,
      });
      const ok = (over: Record<string, unknown> = {}) =>
        compiled.schema.safeParse(answer(over)).success;
      const leaders = (name: string) => fact({ items: [{ name, role: "ceo" }] });
      expect(ok()).toBe(true);
      const quoted = (quote: string) => ({
        team_size: [{ value: { count: 5 }, url: ACME, quote }],
      });
      expect(ok(quoted("five"))).toBe(false);
      expect(ok(quoted("q".repeat(301)))).toBe(false);
      expect(ok(quoted("q".repeat(300)))).toBe(true);
      expect(ok({ team_size: fact({ count: 0 }) })).toBe(false);
      expect(ok({ founded: fact({ year: 20240 }) })).toBe(false);
      expect(ok({ founded: fact({ year: 1799 }) })).toBe(false);
      expect(ok({ headquarters: fact({ country: "RO", city: "c".repeat(200) }) })).toBe(false);
      expect(ok({ leaders: leaders("N".repeat(121)) })).toBe(false);
      expect(ok({ leaders: leaders("Ada") })).toBe(true);
      expect(ok({ industries: fact({ items: ["i".repeat(81)] }) })).toBe(false);
    }
  });

  test("a company's search and pages reach the readers, whose findings fill the view and the contacts", async () => {
    const company = await addCompany();
    const done = await drain(answers());

    const search = done.find((j) => j.nodeId === "read_search");
    const pages = done.find((j) => j.nodeId === "read_pages");
    expect(search?.call.prompt).toContain(`<document url="https://news.example/acme">`);
    expect(search?.call.prompt).toContain(SEARCH_DOC);
    expect(pages?.call.prompt).toContain(`<document url="${ACME}team">`);
    expect(pages?.call.prompt).toContain(PAGE_TEXT);
    expect(search?.call.prompt).toContain("Company: acme.example");
    for (const job of [search, pages]) {
      expect(job?.call.connectors).toContain(READER);
      expect(job?.call.findingMap?.length).toBe(5);
      expect(job?.call.findingMap?.every((m) => m.fromPrompt === true)).toBe(true);
    }
    expect(done.find((j) => j.call.tool === "web.search")?.call.input).toEqual({
      query: '"acme.example" acme.example company employees headquarters founded',
      maxResults: 5,
      excludeDomains: ["acme.example"],
    });
    expect(done.find((j) => j.call.tool === "site.pages")?.call.input).toEqual({
      domain: "acme.example",
      baseUrl: ACME,
    });

    const view = await viewOf(company.id);
    expect(view["fact.team_size"]?.value).toEqual({ count: 42 });
    const contacts = (await (
      await send("GET", `/leads/${company.id}/contacts`)
    ).json()) as ContactsView;
    expect(
      contacts.contacts.map((c) => [c.name, c.urls.map((u) => u.sources.map((s) => s.label))]),
    ).toEqual([["Ada Lovelace", [["leader fact"]]]]);
  });

  test("a worker offering only qwen3:14b, or only qwen3:32b, runs the readers and the fits", async () => {
    const tools = TOOLS.map((t) => `tool:${t}`);
    for (const [domain, model] of [
      ["small.example", READER],
      ["large.example", LARGE_READER],
    ] as const) {
      await addCompany(domain);
      const done = await drain(answers(), [...tools, model]);
      const ran = done.filter((j) => j.call.kind === "llm").map((j) => j.nodeId);
      expect(ran).toContain("read_pages");
      expect(ran.some((id) => id.startsWith("fit-"))).toBe(true);
    }
  });

  test("a company without search results or readable pages gets no reader job", async () => {
    await addCompany();
    const done = await drain({
      tools: {
        "enrich.http": findingResult("site.final_url", ACME),
        "enrich.pages": findingResult("site.links", { careers: [], github: [], status: [] }),
      },
    });
    expect(done.some((j) => j.nodeId === "read_search" || j.nodeId === "read_pages")).toBe(false);
  });

  test("research writes the brief, traits read it from the run, and both reach the view", async () => {
    const company = await addCompany();
    const done = await drain(answers());

    const research = done.find((j) => j.nodeId === "research");
    const traits = done.find((j) => j.nodeId === "traits");
    expect(research?.call.connectors).toEqual([
      SEARCHER,
      "llm:deepseek:deepseek-flash:search",
      READER,
      LARGE_READER,
    ]);
    expect(research?.call.system).toContain("## Buyer situation: Production readiness review");
    expect(research?.call.system).toContain("## Buyer situation: Data sovereignty");
    expect(research?.call.prompt).toContain("Name: acme.example");
    expect(traits?.call.prompt).toContain("## Company\nAcme.");
    expect(traits?.call.prompt).toContain(`1. https://news.example/acme | Acme | ${SEARCH_DOC}`);
    expect(traits?.call.findingMap?.[0]?.fromPrompt).toBe(true);

    const view = await viewOf(company.id);
    expect(view["research.brief"]?.source.url).toBe("https://news.example/acme");
    expect(view["research.brief"]?.value).toMatchObject({ markdown: "## Company\nAcme." });
    expect(view["research.traits"]?.value).toMatchObject({ items: [{ trait: "stage" }] });
  });

  test("a worker offering only a local model researches from the pages enrichment read", async () => {
    const company = await addCompany();
    const done = await drain(answers(), [...TOOLS.map((t) => `tool:${t}`), READER]);

    const research = done.find((j) => j.nodeId === "research");
    expect(research?.call.connectors).toContain(READER);
    expect(research?.call.prompt).toContain("# Pages willy read");
    expect(research?.call.prompt).toContain(`<document url="${ACME}team">`);
    expect(research?.call.prompt).toContain(PAGE_TEXT);
    expect(research?.call.system).toContain(
      "When you cannot search the web, write only from the pages willy read",
    );
    expect(research?.call.findingMap).toEqual([
      expect.objectContaining({
        kind: "research.brief",
        fromPrompt: true,
        cites: "/sources",
        searched: true,
      }),
    ]);
    expect(done.some((j) => j.nodeId === "traits")).toBe(true);
    expect((await viewOf(company.id))["research.brief"]).toBeDefined();
  });

  test("research never waits for a page read: a worker without site.pages still researches", async () => {
    await addCompany();
    const tools = TOOLS.filter((t) => t !== "site.pages").map((t) => `tool:${t}`);
    const done = await drain(answers(), [...tools, SEARCHER]);
    expect(done.some((j) => j.call.tool === "site.pages")).toBe(false);
    expect(done.find((j) => j.nodeId === "research")?.call.prompt).toContain(PAGE_TEXT);
  });

  test("a company without pages read is researched without them", async () => {
    await addCompany();
    const done = await drain({ models: answers().models });
    const research = done.find((j) => j.nodeId === "research");
    expect(research).toBeDefined();
    expect(research?.call.prompt).not.toContain("# Pages willy read");
  });

  test("on a worker offering only a local model, Refit sends fit a company researched there", async () => {
    const company = await addCompany();
    const base = answers();
    await drain({ tools: base.tools, models: { research: base.models.research } }, [
      ...TOOLS.map((t) => `tool:${t}`),
      READER,
    ]);
    expect((await viewOf(company.id))["research.brief"]).toBeDefined();
    const list = (await (await send("GET", "/pipelines")).json()) as { id: string; name: string }[];
    const id = (name: string) => list.find((p) => p.name === name)?.id ?? "";
    const before = (await runsOf("Fit and readiness", company.id)).length;

    const res = await send("POST", `/pipelines/${id("Refit when research is newer")}/runs`, {});
    expect(res.status).toBe(201);
    expect((await runsOf("Fit and readiness", company.id)).length).toBe(before + 1);
  });

  test("a click run of Research refresh researches a company whose brief is old and not a fresh one", async () => {
    const stale = await addCompany("old.example");
    const fresh = await addCompany("new.example");
    await drain();
    for (const [company, seenAt] of [
      [stale, new Date("2026-10-01T00:00:00Z")],
      [fresh, new Date("2026-11-25T00:00:00Z")],
    ] as const) {
      await db.insert(evidence).values({
        entityType: "company",
        entityId: company.id,
        kind: "research.brief",
        value: { markdown: "x", sources: [] } as never,
        sourceUrl: ACME,
        seenAt,
        sourceKind: "step",
      });
    }
    const list = (await (await send("GET", "/pipelines")).json()) as { id: string; name: string }[];
    const refresh = list.find((p) => p.name === "Research refresh");
    expect((await send("POST", `/pipelines/${refresh?.id}/runs`, {})).status).toBe(201);

    const research = list.find((p) => p.name === "Research and traits");
    const started = await db
      .select({ entityId: runs.entityId })
      .from(runs)
      .where(eq(runs.pipelineId, research?.id ?? ""));
    const ids = started.map((r) => r.entityId);
    expect(ids.filter((id) => id === stale.id).length).toBe(2);
    expect(ids.filter((id) => id === fresh.id).length).toBe(1);
  });

  test("a click run of Refit sends fit the companies whose brief was stored after their fit, or that have no fit", async () => {
    const newer = await addCompany("newer.example");
    const older = await addCompany("older.example");
    const unfitted = await addCompany("unfitted.example");
    await drain();
    const finding = (company: { id: string }, kind: string, seenAt: string) =>
      db.insert(evidence).values({
        entityType: "company",
        entityId: company.id,
        kind,
        value: { markdown: "x", sources: [] } as never,
        sourceUrl: ACME,
        seenAt: new Date(seenAt),
        createdAt: new Date(seenAt),
        sourceKind: "step",
      });
    await finding(newer, "research.brief", "2026-11-20T00:00:00Z");
    await finding(newer, "fit", "2026-11-01T00:00:00Z");
    await finding(older, "research.brief", "2026-11-01T00:00:00Z");
    await finding(older, "fit", "2026-11-20T00:00:00Z");
    await finding(unfitted, "research.brief", "2026-11-20T00:00:00Z");
    const list = (await (await send("GET", "/pipelines")).json()) as { id: string; name: string }[];
    const id = (name: string) => list.find((p) => p.name === name)?.id ?? "";

    expect(
      (await send("POST", `/pipelines/${id("Refit when research is newer")}/runs`, {})).status,
    ).toBe(201);

    const started = await db
      .select({ entityId: runs.entityId, trigger: runs.trigger })
      .from(runs)
      .where(eq(runs.pipelineId, id("Fit and readiness")));
    const viaRefit = started
      .filter(
        (r) =>
          r.trigger.kind === "subscribe" &&
          r.trigger.from.pipelineId === id("Refit when research is newer"),
      )
      .map((r) => r.entityId);
    expect(viaRefit.sort()).toEqual([newer.id, unfitted.id].sort());
  });

  test("fit runs after enrichment and again after research, each writing a readiness row per seeded service, the latest winning", async () => {
    const slugs = await activeSlugs();
    const fitAnswers = (score: number) => fitAnswersFor(slugs, score);
    const company = await addCompany();
    const base = answers();
    const first = await drain(
      { tools: base.tools, models: { ...base.models, ...fitAnswers(30) } },
      [...TOOLS.map((t) => `tool:${t}`), REMOTE_READER],
    );
    expect(first.find((j) => j.nodeId === `fit-${slugs[0]}`)?.call.connectors).toContain(READER);
    expect(await db.select().from(readiness)).toHaveLength(slugs.length);

    clock = new Date(NOW.getTime() + 60_000);
    const second = await drain({
      tools: base.tools,
      models: { ...base.models, ...fitAnswers(80) },
    });
    const refit = second.find((j) => j.nodeId === `fit-${slugs[0]}`)?.call.prompt;
    expect(refit).toContain("fact.team_size");
    expect(refit).toContain("research.brief");

    const list = (await (await send("GET", "/pipelines")).json()) as { id: string; name: string }[];
    const fitPipeline = list.find((p) => p.name === "Fit and readiness");
    const fitRuns = await db
      .select({ trigger: runs.trigger, state: runs.state })
      .from(runs)
      .where(eq(runs.pipelineId, fitPipeline?.id ?? ""));
    const from = (name: string) => list.find((p) => p.name === name)?.id ?? null;
    expect(
      fitRuns
        .map((r) => (r.trigger.kind === "subscribe" ? r.trigger.from.pipelineId : null))
        .sort(),
    ).toEqual([from("Enrich and facts"), from("Research and traits")].sort());
    expect(fitRuns.every((r) => r.state === "done")).toBe(true);
    expect(await db.select().from(readiness)).toHaveLength(2 * slugs.length);
    const latest = await latestReadiness(db, [company.id]);
    expect(latest.map((r) => [r.service.slug, r.score]).sort()).toEqual(
      slugs.map((slug) => [slug, 80]).sort(),
    );
  });

  test("a person's team size of any shape never stops a fit run, and only a numeric count over 200 disqualifies", async () => {
    const shapes: [string, unknown][] = [
      ["n250.example", 250],
      ["s250.example", "250"],
      ["scount.example", { count: "250" }],
      ["ncount.example", { count: null }],
      ["big.example", { count: 250 }],
    ];
    const ids: Record<string, string> = {};
    for (const [domain, value] of shapes) {
      const company = await addCompany(domain);
      await enter(company.id, "fact.team_size", value);
      ids[domain] = company.id;
    }
    const base = answers();
    const done = await drain({ tools: base.tools, models: base.models }, [
      ...TOOLS.map((t) => `tool:${t}`),
      REMOTE_READER,
    ]);

    for (const [domain] of shapes) {
      const fitRuns = await runsOf("Fit and readiness", ids[domain] ?? "");
      expect({ domain, states: fitRuns.map((r) => r.state) }).toEqual({ domain, states: ["done"] });
    }
    expect(done.filter((j) => j.nodeId.startsWith("fit-")).length).toBeGreaterThan(0);
    const big = await latestReadiness(db, [ids["big.example"] ?? ""]);
    expect(big.length).toBeGreaterThan(0);
    expect(big.every((r) => r.disqualified)).toBe(true);
    const small = await latestReadiness(db, [ids["n250.example"] ?? ""]);
    expect(small.some((r) => r.disqualified)).toBe(false);
  });

  test("a person's site links or feeds of any shape never stop the runs that read them", async () => {
    const entries: [string, string, unknown][] = [
      ["links5.example", "site.links", 5],
      ["links-num.example", "site.links", { github: 3 }],
      ["links-null.example", "site.links", { github: null }],
      ["feeds5.example", "site.feeds", 5],
      ["feeds-str.example", "site.feeds", { items: "x" }],
    ];
    const ids: Record<string, string> = {};
    for (const [domain, kind, value] of entries) {
      const company = await addCompany(domain);
      await enter(company.id, kind, value);
      ids[domain] = company.id;
    }
    const base = answers();
    await drain({ tools: base.tools, models: base.models });

    for (const [domain] of entries) {
      const id = ids[domain] ?? "";
      for (const name of ["GitHub", "Posts"]) {
        const states = (await runsOf(name, id)).map((r) => [r.state, r.reason]);
        expect({ domain, name, states }).toEqual({ domain, name, states: [["done", null]] });
      }
    }
  });

  test("a service activated after seeding gets no readiness row", async () => {
    await db
      .insert(services)
      .values({ slug: "late", name: "Late service", pitch: "Added later", active: true });
    const company = await addCompany();
    const base = answers();
    await drain({ tools: base.tools, models: base.models }, [
      ...TOOLS.map((t) => `tool:${t}`),
      READER,
    ]);

    const latest = await latestReadiness(db, [company.id]);
    expect(latest.map((r) => r.service.slug)).not.toContain("late");
  });

  test("a company of more than 200 people is disqualified for every service without a fit call", async () => {
    const company = await addCompany();
    const base = answers();
    const models = {
      ...base.models,
      read_search: {
        findings: finding("search_read.team_size", { count: 500 }, "https://news.example/acme"),
      },
    };
    const reader = [...TOOLS.map((t) => `tool:${t}`), REMOTE_READER];
    const first = await drain({ tools: base.tools, models }, reader);
    expect(first.some((j) => j.nodeId.startsWith("fit-"))).toBe(true);

    clock = new Date(NOW.getTime() + 60_000);
    const second = await drain({ tools: base.tools, models });

    expect(second.some((j) => j.nodeId.startsWith("fit-"))).toBe(false);
    const latest = await latestReadiness(db, [company.id]);
    expect(latest.length).toBeGreaterThan(0);
    expect(latest.every((r) => r.disqualified && r.score === 0)).toBe(true);
  });

  test("the seeded fit pipeline runs by click on one company, and a second click while it runs is refused", async () => {
    const slugs = await activeSlugs();
    const company = await addCompany();
    const other = await addCompany("other.example");
    const base = answers();
    await drain({ tools: base.tools, models: { ...base.models, ...fitAnswersFor(slugs, 30) } });

    const list = (await (await send("GET", "/pipelines")).json()) as {
      id: string;
      seed?: string;
    }[];
    const fit = list.find((p) => p.seed === "fit");
    expect(fit).toBeDefined();
    const entity = { type: "company", id: company.id };
    clock = new Date(NOW.getTime() + 60_000);
    expect((await send("POST", `/pipelines/${fit?.id}/runs`, { entity })).status).toBe(201);
    const again = await send("POST", `/pipelines/${fit?.id}/runs`, { entity });
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: "active_run" });

    const otherBefore = (await runsOf("Fit and readiness", other.id)).length;
    await drain({ models: fitAnswersFor(slugs, 60) });
    expect((await runsOf("Fit and readiness", other.id)).length).toBe(otherBefore);
    const latest = await latestReadiness(db, [company.id]);
    expect(latest.map((r) => r.score)).toEqual(slugs.map(() => 60));
  });

  test("a click run of the fit pipeline on a company refits it and writes a readiness row per service", async () => {
    const slugs = await activeSlugs();
    const company = await addCompany();
    const base = answers();
    await drain({ tools: base.tools, models: { ...base.models, ...fitAnswersFor(slugs, 30) } });
    const before = (await db.select().from(readiness)).length;

    const list = (await (await send("GET", "/pipelines")).json()) as { id: string; name: string }[];
    const fit = list.find((p) => p.name === "Fit and readiness");
    clock = new Date(NOW.getTime() + 60_000);
    const res = await send("POST", `/pipelines/${fit?.id}/runs`, {
      entity: { type: "company", id: company.id },
    });
    expect(res.status).toBe(201);
    await drain({ models: fitAnswersFor(slugs, 70) });

    expect(await db.select().from(readiness)).toHaveLength(before + slugs.length);
    const latest = await latestReadiness(db, [company.id]);
    expect(latest.map((r) => [r.service.slug, r.score]).sort()).toEqual(
      slugs.map((slug) => [slug, 70]).sort(),
    );
  });
});
