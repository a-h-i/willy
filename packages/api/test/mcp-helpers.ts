import { expect } from "bun:test";
import type { ContactRole, DraftChannels } from "@willy/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { companies, contacts, drafts, leads, services, users } from "../src/db/schema";
import { ACTIVATED } from "./helpers";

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
    .values({ slug, name: `Service ${slug}`, pitch: "p", ...ACTIVATED })
    .onConflictDoNothing();
  const [row] = await db.select({ id: services.id }).from(services).where(eq(services.slug, slug));
  return row?.id as string;
}

async function seedCompany(db: Db, domain: string) {
  const [company] = await db
    .insert(companies)
    .values({ domain, name: `Co ${domain}` })
    .returning({ id: companies.id });
  const id = company?.id as string;
  await db.insert(leads).values({ companyId: id, status: "ready", statusAt: SEED_NOW });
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

/** The largest company: 30 contacts in all six roles, 8 services (or `services`) with a ~2 000-char draft of 4 versions in each of their six role slots, the first one 64 KB, and 3 more one-version drafts for another service. */
export async function seedLargeCompany(db: Db, opts: { services?: number } = {}) {
  largeSeq += 1;
  const author = await seedAuthor(db);
  const domain = `large-${largeSeq}.example`;
  const id = await seedCompany(db, domain);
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

/** An ordinary Ready lead: 4 contacts, 5 services, and a ~2 000-char draft for founder and technical on the first 3. */
export async function seedOrdinaryLead(db: Db) {
  ordinarySeq += 1;
  const author = await seedAuthor(db);
  const domain = `ordinary-${ordinarySeq}.example`;
  const id = await seedCompany(db, domain);
  const people = await seedContacts(db, id, [
    ["founder"],
    ["technical"],
    ["founder"],
    ["technical"],
  ]);
  const rows: DraftRow[] = [];
  for (let s = 0; s < 5; s++) {
    const serviceId = await seedService(db, `ord-${s + 1}`);
    if (s >= 3) continue;
    for (const role of ["founder", "technical"] as ContactRole[]) {
      rows.push(
        ...slotVersions(
          {
            companyId: id,
            roleKind: role,
            serviceId,
            contactId: people.find((p) => p.roleKinds.includes(role))?.id as string,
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
