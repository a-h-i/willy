import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ContactsView } from "@willy/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { leads, runNodes, runs } from "../src/db/schema";
import { startRun } from "../src/engine";
import { insertCompany, insertPipeline } from "./engine-fixtures";
import { captureRefresh, testApp } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

const NOW = new Date("2026-12-01T10:00:00.000Z");
const WIKI = "https://www.wikidata.org/wiki/Q1";

let app: App;
let db: Db;
let userId: string;
let companyId: string;
let pipelineId: string;
let refresh: ReturnType<typeof captureRefresh> | undefined;

const send = (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

beforeEach(async () => {
  let user: { id: string };
  ({ app, db, user } = await testApp({ now: () => NOW }));
  userId = user.id;
  companyId = (await insertCompany(db)).id;
  await db.insert(leads).values({ companyId, status: "new", statusAt: NOW });
  pipelineId = await insertPipeline(db, {
    nodes: [{ id: "lc", type: "leader_contacts", config: {} }],
    edges: [],
  });
});

afterEach(() => refresh?.restore());

async function addLeaders(items: unknown[]) {
  const res = await send("POST", `/entities/company/${companyId}/evidence`, {
    kind: "wikidata.leaders",
    value: { items },
    source: { url: WIKI },
  });
  expect(res.status).toBe(201);
}

async function run(
  entity: { type: "company"; id: string } | null = { type: "company", id: companyId },
) {
  const started = await db.transaction((tx) =>
    startRun(tx, { pipelineId, entity, trigger: { kind: "click", userId } }),
  );
  if (!("runId" in started)) throw new Error("run not started");
  const [row] = await db.select().from(runs).where(eq(runs.id, started.runId));
  const [node] = await db.select().from(runNodes).where(eq(runNodes.runId, started.runId));
  return { run: row, node };
}

async function contactsView(): Promise<ContactsView> {
  const res = await send("GET", `/leads/${companyId}/contacts`);
  expect(res.status).toBe(200);
  return (await res.json()) as ContactsView;
}

describe("the leader_contacts node", () => {
  test("a leader becomes an unverified contact with a leader fact URL, the item's own or the finding's", async () => {
    await addLeaders([
      { name: "Ada Lovelace", role: "ceo", url: "https://acme.example/team/ada" },
      { name: "Charles Babbage", role: "founder" },
    ]);
    refresh = captureRefresh();

    const { run: done } = await run();

    expect(done?.state).toBe("done");
    const { contacts } = await contactsView();
    expect(
      contacts.map((c) => ({
        name: c.name,
        roleKinds: c.roleKinds,
        urls: c.urls.map((u) => ({
          url: u.url,
          verified: u.verified,
          labels: u.sources.map((s) => s.label),
        })),
      })),
    ).toEqual([
      {
        name: "Ada Lovelace",
        roleKinds: ["executive"],
        urls: [{ url: "https://acme.example/team/ada", verified: false, labels: ["leader fact"] }],
      },
      {
        name: "Charles Babbage",
        roleKinds: ["founder"],
        urls: [{ url: "https://wikidata.org/wiki/Q1", verified: false, labels: ["leader fact"] }],
      },
    ]);
    expect(refresh.messages.map((m) => m.subject)).toContain(`refresh.lead.${companyId}`);
  });

  test("a leader whose name or title the contact form would refuse creates no contact", async () => {
    await addLeaders([
      { name: "N".repeat(121), role: "ceo" },
      { name: "Ada Lovelace", role: "T".repeat(201) },
      { name: "Charles Babbage", role: "founder" },
    ]);
    refresh = captureRefresh();

    const { run: done } = await run();

    expect(done?.state).toBe("done");
    expect((await contactsView()).contacts.map((c) => c.name)).toEqual(["Charles Babbage"]);
  });

  test("a person's fact.leaders with a bad item adds the good items and the run finishes", async () => {
    const res = await send("POST", `/entities/company/${companyId}/evidence`, {
      kind: "fact.leaders",
      value: {
        items: [
          { name: "Bad", role: null },
          { name: "Ada Lovelace", role: "ceo" },
        ],
      },
      source: { url: WIKI },
    });
    expect(res.status).toBe(201);
    refresh = captureRefresh();

    const { run: done } = await run();

    expect(done?.state).toBe("done");
    expect((await contactsView()).contacts.map((c) => c.name)).toEqual(["Ada Lovelace"]);
  });

  test("a person's fact.leaders that is not a list of items adds nothing and the run finishes", async () => {
    const res = await send("POST", `/entities/company/${companyId}/evidence`, {
      kind: "fact.leaders",
      value: { people: "Ada" },
      source: { url: WIKI },
    });
    expect(res.status).toBe(201);
    refresh = captureRefresh();

    const { run: done } = await run();

    expect(done?.state).toBe("done");
    expect((await contactsView()).contacts).toEqual([]);
  });

  test("a second run adds nothing and touches nothing", async () => {
    await addLeaders([{ name: "Ada Lovelace", role: "ceo" }]);
    await run();
    const before = await contactsView();
    refresh = captureRefresh();

    await run();

    expect(await contactsView()).toEqual(before);
    expect(refresh.messages.map((m) => m.subject)).not.toContain(`refresh.lead.${companyId}`);
  });

  test("fields a person set are kept and a URL they removed is not re-added", async () => {
    await addLeaders([{ name: "Ada Lovelace", role: "ceo" }]);
    await run();
    const [ada] = (await contactsView()).contacts;
    if (!ada) throw new Error("no contact");
    const edit = await send("PATCH", `/contacts/${ada.id}`, {
      roleKinds: ["sales"],
      addUrls: ["https://acme.example/ada"],
      removeUrls: ["https://wikidata.org/wiki/Q1"],
    });
    expect(edit.status).toBe(200);
    await addLeaders([{ name: "Ada Lovelace", role: "cto" }]);

    await run();

    const [after] = (await contactsView()).contacts;
    expect(after?.roleKinds).toEqual(["sales"]);
    expect(after?.urls.map((u) => u.url)).toEqual(["https://acme.example/ada"]);
  });

  test("a hidden contact stays hidden", async () => {
    await addLeaders([{ name: "Ada Lovelace", role: "ceo" }]);
    await run();
    const [ada] = (await contactsView()).contacts;
    if (!ada) throw new Error("no contact");
    expect((await send("POST", `/contacts/${ada.id}/hide`)).status).toBe(200);
    await addLeaders([{ name: "Ada Lovelace", role: "cto", url: "https://acme.example/ada" }]);

    await run();

    const view = await contactsView();
    expect(view.contacts).toEqual([]);
    expect(view.hidden.map((h) => h.name)).toEqual(["Ada Lovelace"]);
  });

  test("a company without leaders gets no contacts and the run is done", async () => {
    const { run: done } = await run();

    expect(done?.state).toBe("done");
    expect((await contactsView()).contacts).toEqual([]);
  });

  test("a run without a company stops at the node", async () => {
    const { run: stopped, node } = await run(null);

    expect(stopped?.state).toBe("stopped");
    expect(node).toMatchObject({ nodeId: "lc", state: "failed" });
  });
});
