import { expect } from "bun:test";
import {
  type ContactRole,
  type DraftChannels,
  type EnrichStep,
  type PageKind,
  PageKindSchema,
  type Signal,
  signalKey,
} from "@willy/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import {
  companies,
  companyPages,
  contacts,
  drafts,
  leads,
  ruleResults,
  services,
  signals,
  users,
} from "../src/db/schema";
import { ACTIVATED, insertFit } from "./helpers";

type App = {
  request: (input: Request | string, init?: RequestInit) => Response | Promise<Response>;
};

/** The legacy-era protocol revision the raw helpers speak. */
export const LEGACY_REVISION = "2025-11-25";

/** The result budget of every MCP tool call, in characters of compact JSON. */
export const RESULT_BUDGET = 40_000;

type RpcMessage = {
  jsonrpc: "2.0";
  id?: number | string;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
};

/** The JSON-RPC message of a response, from a JSON body or the first SSE `data:` frame. */
async function messageOf(res: Response): Promise<RpcMessage | null> {
  const text = await res.text();
  if (text === "") return null;
  if (!(res.headers.get("content-type") ?? "").includes("text/event-stream")) {
    return JSON.parse(text) as RpcMessage;
  }
  const data = text.split("\n").find((line) => line.startsWith("data:"));
  return data ? (JSON.parse(data.slice("data:".length)) as RpcMessage) : null;
}

let nextId = 1;

/** Sends one legacy-era JSON-RPC request to `/mcp` with the token, as a 2025-11-25 client does. */
export async function mcpRpc(
  app: App,
  token: string | null,
  method: string,
  params: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) {
  const res = await app.request("/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": LEGACY_REVISION,
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
  });
  return { status: res.status, headers: res.headers, message: await messageOf(res) };
}

export type ToolCall = { isError: boolean; body: Record<string, unknown>; text: string };

/** Calls a tool over the legacy era and parses its one text block as JSON. */
export async function callTool(
  app: App,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolCall> {
  const { status, message } = await mcpRpc(app, token, "tools/call", { name, arguments: args });
  expect(status).toBe(200);
  expect(message?.error).toBeUndefined();
  const result = message?.result as {
    isError?: boolean;
    content: { type: string; text: string }[];
  };
  expect(result.content).toHaveLength(1);
  const text = result.content[0]?.text ?? "";
  return { isError: result.isError === true, body: JSON.parse(text), text };
}

/** Fails unless the call's compact JSON text fits the result budget. */
export function expectWithinBudget(result: ToolCall): void {
  expect(result.text.length).toBeLessThanOrEqual(RESULT_BUDGET);
}

const SEED_NOW = new Date("2026-12-03T09:00:00.000Z");
const SEED_BEFORE = new Date("2026-12-02T09:00:00.000Z");
const SEED_ROLES: ContactRole[] = [
  "founder",
  "executive",
  "technical",
  "sales",
  "product",
  "other",
];
const PAGE_KINDS = PageKindSchema.options;

/** A text of exactly `n` characters made of the repeated phrase. */
export const textOf = (phrase: string, n: number) =>
  phrase.repeat(Math.ceil(n / phrase.length)).slice(0, n);

/** The channels of a draft of about `chars` characters. */
const channelsOf = (label: string, chars: number): DraftChannels => ({
  email: {
    subject: `${label}: a short subject line for the outreach`,
    body: textOf(`${label} body. `, chars),
  },
  linkedinNote: "",
  linkedinFollowup: "",
});

/** The id of a user to author seeded drafts: the first user, else a new one. */
async function seedAuthor(db: Db): Promise<string> {
  const [found] = await db.select({ id: users.id }).from(users).limit(1);
  if (found) return found.id;
  const [row] = await db
    .insert(users)
    .values({
      name: "Biff Loman",
      email: "biff@loman.example",
      passwordHash: "x",
      createdAt: SEED_NOW,
    })
    .returning({ id: users.id });
  return row?.id as string;
}

/** The service's id, inserting it active with the slug when it is new. */
export async function seedService(db: Db, slug: string): Promise<string> {
  await db
    .insert(services)
    .values({ slug, name: `Service ${slug}`, pitch: "p", llmThreshold: 25, ...ACTIVATED })
    .onConflictDoNothing();
  const [row] = await db.select({ id: services.id }).from(services).where(eq(services.slug, slug));
  return row?.id as string;
}

/** Passed rules and a current fit of the score citing the keys, each a `tech:tech <n>` or `post:<url>` signal or a `page:<url>` page; returns the fit. */
export async function seedFit(
  db: Db,
  companyId: string,
  serviceId: string,
  score: number,
  cited: string[],
) {
  await seedRules(db, companyId, serviceId, true);
  return insertFit(db, {
    companyId,
    serviceId,
    score,
    rationale: [
      { text: `Fits for reasons ${cited.join(", ")}.`, citationKeys: cited },
      { text: "Another reason without a citation.", citationKeys: [] },
    ],
    citations: cited.map((key) =>
      key.startsWith("page:")
        ? pageCitation(key)
        : key.startsWith("web:")
          ? webCitation(key)
          : signalCitation(key),
    ),
  });
}

const webCitation = (key: string) => ({
  source: "web" as const,
  key: key as `web:${string}`,
  url: `https://news.example/${key.slice("web:".length)}`,
  title: "A news piece",
  citedText: "cited web text",
  researchedAt: SEED_NOW.toISOString(),
});

const pageCitation = (key: string) => ({
  source: "page" as const,
  key: key as `page:${string}`,
  url: key.slice("page:".length),
  kind: "about" as const,
  excerpt: "cited page text",
  fetchedAt: SEED_NOW.toISOString(),
});

const signalCitation = (key: string) => ({
  source: "signal" as const,
  key,
  ...(key.startsWith("post:")
    ? {
        type: "post" as const,
        step: "posts" as const,
        value: { platform: "blog" as const, title: "Post", role: "founder" as const },
        url: key.slice("post:".length),
      }
    : {
        type: "tech" as const,
        step: "http" as const,
        value: { name: key.replace("tech:tech", "Tech") },
        url: "https://cited.example/",
      }),
  strength: "weak" as const,
  observedAt: SEED_NOW.toISOString(),
  firstSeenAt: SEED_NOW.toISOString(),
});

/** The service's rule result for the company: passed with score 30, or failed with score 10. */
export async function seedRules(db: Db, companyId: string, serviceId: string, passed: boolean) {
  const values = {
    score: passed ? 30 : 10,
    passed,
    disqualified: false,
    matches: [],
    rulesUpdatedAt: SEED_NOW,
    evaluatedAt: SEED_NOW,
  };
  await db
    .insert(ruleResults)
    .values({ companyId, serviceId, ...values })
    .onConflictDoUpdate({ target: [ruleResults.companyId, ruleResults.serviceId], set: values });
}

export type SeedSignal = {
  step: EnrichStep;
  signal: { type: Signal["type"]; url: string; value: Signal["value"]; evidence?: string };
};

export async function seedSignals(db: Db, companyId: string, list: SeedSignal[]) {
  const strengths = ["strong", "medium", "weak"] as const;
  await db.insert(signals).values(
    list.map(({ step, signal }, i) => ({
      companyId,
      step,
      type: signal.type,
      value: signal.value,
      url: signal.url,
      strength: strengths[i % 3] ?? "weak",
      observedAt: new Date(SEED_NOW.getTime() - i * 60_000),
      key: signalKey(signal as Pick<Signal, "type" | "value" | "url">),
      evidence: signal.evidence ?? null,
    })),
  );
}

/** Page, post and tech signals of a company, with each page's text stored; tech signals carry evidence. */
async function seedEvidence(
  db: Db,
  company: { id: string; domain: string },
  counts: { pages: number; posts: number; tech: number },
) {
  const list: SeedSignal[] = [];
  for (let i = 0; i < counts.pages; i++) {
    const kind = PAGE_KINDS[i % PAGE_KINDS.length] as PageKind;
    const url = `https://${company.domain}/page-${i}`;
    list.push({
      step: i < PAGE_KINDS.length ? "pages" : "search",
      signal: { type: "page", url, value: { kind, title: `Page ${i}` } },
    });
  }
  for (let i = 0; i < counts.posts; i++) {
    list.push({
      step: "posts",
      signal: {
        type: "post",
        url: `https://blog.${company.domain}/post-${i}`,
        value: { platform: "blog", title: `Post ${i}`, role: "founder" },
        evidence: textOf(`Post ${i} text. `, 500),
      },
    });
  }
  for (let i = 0; i < counts.tech; i++) {
    list.push({
      step: "http",
      signal: {
        type: "tech",
        url: `https://${company.domain}/`,
        value: { name: `Tech ${i}` },
        evidence: `tech ${i} seen in a script tag`,
      },
    });
  }
  await seedSignals(db, company.id, list);
  if (counts.pages > 0) {
    await db.insert(companyPages).values(
      Array.from({ length: counts.pages }, (_, i) => ({
        companyId: company.id,
        url: `https://${company.domain}/page-${i}`,
        kind: PAGE_KINDS[i % PAGE_KINDS.length] as PageKind,
        text: textOf(`Page ${i} text. `, 2_000),
      })),
    );
  }
}

async function seedCompany(db: Db, domain: string, score: number) {
  const [company] = await db
    .insert(companies)
    .values({ domain, name: `Co ${domain}` })
    .returning({ id: companies.id });
  const id = company?.id as string;
  await db.insert(leads).values({ companyId: id, status: "ready", statusAt: SEED_NOW, score });
  return id;
}

export async function seedContacts(
  db: Db,
  companyId: string,
  roles: ContactRole[][],
  prefix = "Person",
) {
  const rows = await db
    .insert(contacts)
    .values(
      roles.map((roleKinds, i) => ({
        companyId,
        name: `${prefix} ${String(i).padStart(2, "0")}`,
        nameKey: `${prefix.toLowerCase()} ${String(i).padStart(2, "0")}`,
        title: `Title ${i}`,
        roleKinds,
        knownPersonally: true,
        createdAt: SEED_BEFORE,
        updatedAt: SEED_BEFORE,
      })),
    )
    .returning({ id: contacts.id, roleKinds: contacts.roleKinds });
  return rows;
}

type DraftRow = typeof drafts.$inferInsert;

/** A slot's versions, oldest first; the last is current and has the given channels. */
function slotVersions(
  base: Omit<DraftRow, "channels" | "createdAt" | "supersededAt">,
  versions: number,
  current: DraftChannels,
): DraftRow[] {
  return Array.from({ length: versions }, (_, v) => ({
    ...base,
    channels: v === versions - 1 ? current : channelsOf(`Older ${v}`, 300),
    createdAt: new Date(SEED_NOW.getTime() - (versions - v) * 60_000),
    supersededAt:
      v === versions - 1 ? null : new Date(SEED_NOW.getTime() - (versions - v - 1) * 60_000),
  }));
}

let largeSeq = 0;

/** The largest company: 120 signals (20 pages of 2 000 chars, 10 posts), 30 contacts in all six roles, 8 passing services (or `services`) with a ~2 000-char draft of 4 versions in each of their slots, the first one 64 KB, and 3 slots no longer suggested. */
export async function seedLargeCompany(db: Db, opts: { services?: number } = {}) {
  largeSeq += 1;
  const author = await seedAuthor(db);
  const domain = `large-${largeSeq}.example`;
  const id = await seedCompany(db, domain, 90);
  await seedEvidence(db, { id, domain }, { pages: 20, posts: 10, tech: 90 });
  const people = await seedContacts(
    db,
    id,
    Array.from({ length: 30 }, (_, i) => [SEED_ROLES[i % 6] as ContactRole]),
  );
  const personFor = (role: ContactRole) =>
    people.find((p) => p.roleKinds.includes(role))?.id as string;
  const rows: DraftRow[] = [];
  const slugs: string[] = [];
  for (let s = 0; s < (opts.services ?? 8); s++) {
    const slug = `large-svc-${s + 1}`;
    slugs.push(slug);
    const serviceId = await seedService(db, slug);
    const fit = await seedFit(db, id, serviceId, 90 - s, [
      `tech:tech ${80 + s}`,
      `post:https://blog.${domain}/post-${s}`,
    ]);
    for (const role of SEED_ROLES) {
      const first = s === 0 && role === "founder";
      const current = first
        ? {
            ...channelsOf(`${slug} ${role}`, 0),
            email: { subject: "Big", body: textOf("big draft. ", 64_000) },
          }
        : channelsOf(`${slug} ${role}`, 2_000);
      rows.push(
        ...slotVersions(
          {
            companyId: id,
            roleKind: role,
            serviceId,
            contactId: personFor(role),
            fitId: fit.id,
            fitSeq: fit.seq,
            authorId: author,
            via: "web",
          },
          4,
          current,
        ),
      );
    }
  }
  const old = await seedService(db, "large-old");
  for (const role of ["founder", "executive", "technical"] as ContactRole[]) {
    rows.push(
      ...slotVersions(
        {
          companyId: id,
          roleKind: role,
          serviceId: old,
          contactId: personFor(role),
          authorId: author,
          via: "web",
        },
        1,
        channelsOf(`old ${role}`, 500),
      ),
    );
  }
  await db.insert(drafts).values(rows);
  return { companyId: id, domain, slugs };
}

let ordinarySeq = 0;

/** An ordinary lead: 40 signals of which 10 pages or posts, 4 contacts, 5 services of which 3 pass, and a ~2 000-char draft in each of its 6 suggested slots. */
export async function seedOrdinaryLead(db: Db) {
  ordinarySeq += 1;
  const author = await seedAuthor(db);
  const domain = `ordinary-${ordinarySeq}.example`;
  const id = await seedCompany(db, domain, 70);
  await seedEvidence(db, { id, domain }, { pages: 5, posts: 5, tech: 30 });
  const people = await seedContacts(db, id, [
    ["founder"],
    ["technical"],
    ["founder"],
    ["technical"],
  ]);
  const rows: DraftRow[] = [];
  for (let s = 0; s < 5; s++) {
    const serviceId = await seedService(db, `ord-${s + 1}`);
    if (s >= 3) {
      await seedRules(db, id, serviceId, false);
      continue;
    }
    const fit = await seedFit(db, id, serviceId, 85 - s, [`tech:tech ${20 + s}`]);
    for (const role of ["founder", "technical"] as ContactRole[]) {
      rows.push(
        ...slotVersions(
          {
            companyId: id,
            roleKind: role,
            serviceId,
            contactId: people.find((p) => p.roleKinds.includes(role))?.id as string,
            fitId: fit.id,
            fitSeq: fit.seq,
            authorId: author,
            via: "web",
          },
          1,
          channelsOf(`ord-${s + 1} ${role}`, 2_000),
        ),
      );
    }
  }
  await db.insert(drafts).values(rows);
  return { companyId: id, domain };
}
