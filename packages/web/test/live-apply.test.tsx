import { afterEach, describe, expect, jest, mock, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LIVE } from "@willy/shared";
import { useLiveSettings } from "../src/live/apply";
import { LiveContext } from "../src/live/subscriptions";
import { SourcesSection } from "../src/settings/sources/sources-section";
import { Issues } from "../src/system/issues";
import { Queue } from "../src/system/queue";
import { useWorkers, WORKERS_KEY } from "../src/system/use-workers";
import { renderWithClient, reply } from "./helpers";
import { detail, fakeLead, ID, note, renderLead, withFakeTimers } from "./lead-fixtures";
import { liveHub } from "./live-helpers";

const base = Date.parse("2026-12-02T10:00:00.000Z");
const at = (seconds: number) => new Date(base + seconds * 1000).toISOString();
const asOfHeader = (seconds: number) => new Headers({ "X-Willy-As-Of": at(seconds) });
const withAsOf = (body: unknown, seconds = 0, status = 200) => ({
  ...reply(status, body),
  headers: asOfHeader(seconds),
});

const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
const calls = (fn: unknown) => (fn as { mock: { calls: unknown[] } }).mock.calls.length;
const settle = () => act(async () => new Promise((r) => setTimeout(r, 40)));
const named = (name: string) => detail({ company: { ...detail().company, name } });
const contactsLoaded = async () =>
  within(await screen.findByRole("region", { name: "Contacts" })).findByText("No contacts yet");
const visible = () => window.dispatchEvent(new Event("visibilitychange"));

/** A fake lead whose lead reads carry `X-Willy-As-Of: at(0)`. */
function liveLead(log: unknown[] = [], nextCursor: string | null = null) {
  const fake = fakeLead([detail()], [{ items: log, nextCursor }]);
  fake.leads[":companyId"].$get = mock(async () => withAsOf(detail()));
  const read = fake.leads[":companyId"].log.$get;
  fake.leads[":companyId"].log.$get = mock(async (...args: unknown[]) => {
    const res = await (read as (...a: unknown[]) => Promise<ReturnType<typeof reply>>)(...args);
    return { ...res, headers: asOfHeader(0) };
  });
  return fake;
}

const headerName = (name: string) => screen.findByRole("heading", { name });

function WorkerNames() {
  const workers = useWorkers();
  return <p>{workers.data?.map((w) => w.name).join(",")}</p>;
}

function SettingsProbe() {
  useLiveSettings();
  return null;
}

afterEach(() => cleanup());

describe("the lead page follows its payloads", () => {
  test("a lead payload replaces the lead page's data without a request", async () => {
    const hub = liveHub();
    const fake = liveLead();
    renderLead(fake, "", { live: hub.value });
    await headerName("Loman Logistics");
    await hub.deliver(LIVE.lead(ID), { asOf: at(5), data: named("Loman Renamed") });
    expect(await headerName("Loman Renamed")).toBeTruthy();
    await settle();
    expect(calls(fake.leads[":companyId"].$get)).toBe(1);
  });

  test("a payload older than the cached asOf is dropped", async () => {
    const hub = liveHub();
    renderLead(liveLead(), "", { live: hub.value });
    await headerName("Loman Logistics");
    await hub.deliver(LIVE.lead(ID), { asOf: at(-5), data: named("Stale Name") });
    await settle();
    expect(screen.queryByRole("heading", { name: "Stale Name" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Loman Logistics" })).toBeTruthy();
  });

  test("a payload with the same asOf applies", async () => {
    const hub = liveHub();
    renderLead(liveLead(), "", { live: hub.value });
    await headerName("Loman Logistics");
    await hub.deliver(LIVE.lead(ID), { asOf: at(0), data: named("Same Time") });
    expect(await headerName("Same Time")).toBeTruthy();
  });

  test("a deleted lead shows not found", async () => {
    const hub = liveHub();
    renderLead(liveLead(), "", { live: hub.value });
    await headerName("Loman Logistics");
    await hub.deliver(LIVE.lead(ID), { asOf: at(5), data: null, deleted: true });
    expect(await screen.findByText("Lead not found")).toBeTruthy();
  });

  test("a lead payload marks the lead's contacts stale", async () => {
    const hub = liveHub();
    const fake = liveLead();
    renderLead(fake, "", { live: hub.value });
    await contactsLoaded();
    expect(calls(fake.leads[":companyId"].contacts.$get)).toBe(1);
    await hub.deliver(LIVE.lead(ID), { asOf: at(5), data: named("Loman Renamed") });
    await waitFor(() => expect(calls(fake.leads[":companyId"].contacts.$get)).toBe(2));
  });

  test("a lead payload does not refetch the log", async () => {
    const hub = liveHub();
    const fake = liveLead();
    renderLead(fake, "", { live: hub.value });
    await contactsLoaded();
    await hub.deliver(LIVE.lead(ID), { asOf: at(5), data: named("Loman Renamed") });
    await settle();
    expect(calls(fake.leads[":companyId"].log.$get)).toBe(1);
  });

  test("the lead page does not refetch on focus while live", async () => {
    const hub = liveHub();
    const fake = liveLead();
    renderLead(fake, "", { live: hub.value });
    await headerName("Loman Logistics");
    fireEvent(window, new Event("focus"));
    visible();
    await settle();
    expect(calls(fake.leads[":companyId"].$get)).toBe(1);
    expect(calls(fake.leads[":companyId"].log.$get)).toBe(1);
  });

  test("the lead page refetches on focus when not live", async () => {
    const hub = liveHub("off");
    const fake = liveLead();
    renderLead(fake, "", { live: hub.value });
    await headerName("Loman Logistics");
    visible();
    await waitFor(() => expect(calls(fake.leads[":companyId"].$get)).toBe(2));
  });

  test("a payload that does not parse refetches once within 2 seconds", async () => {
    const hub = liveHub();
    const fake = liveLead();
    renderLead(fake, "", { live: hub.value });
    await headerName("Loman Logistics");
    await hub.deliverRaw(LIVE.lead(ID), "not json");
    await hub.deliverRaw(LIVE.lead(ID), "{}");
    await hub.deliverRaw(LIVE.lead(ID), JSON.stringify({ asOf: at(5), data: { nope: 1 } }));
    await settle();
    expect(calls(fake.leads[":companyId"].$get)).toBe(2);
  });

  test("data null refetches", async () => {
    const hub = liveHub();
    const fake = liveLead();
    renderLead(fake, "", { live: hub.value });
    await headerName("Loman Logistics");
    await hub.deliver(LIVE.lead(ID), { asOf: at(5), data: null });
    await waitFor(() => expect(calls(fake.leads[":companyId"].$get)).toBe(2));
  });

  test("a payload during a refetch is not lost to the older reply", async () => {
    const hub = liveHub();
    const fake = liveLead();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let n = 0;
    fake.leads[":companyId"].$get = mock(async () => {
      if (n++ === 0) return withAsOf(detail());
      if (n === 2) await gate;
      return withAsOf(n === 2 ? detail() : named("Loman Renamed"), n === 2 ? 1 : 6);
    });
    const queryClient = newClient();
    renderLead(fake, "", { live: hub.value, queryClient });
    await headerName("Loman Logistics");
    void queryClient.invalidateQueries({ queryKey: ["lead", ID], exact: true });
    await waitFor(() => expect(calls(fake.leads[":companyId"].$get)).toBe(2));
    await hub.deliver(LIVE.lead(ID), { asOf: at(5), data: named("Loman Renamed") });
    release();
    await waitFor(() => expect(calls(fake.leads[":companyId"].$get)).toBe(3));
    expect(await headerName("Loman Renamed")).toBeTruthy();
  });

  test("the lead page no longer polls while a fit job is active", async () => {
    await withFakeTimers(async (advance) => {
      const fake = fakeLead([detail({ activeFitJobs: ["devops"], evaluationPending: true })]);
      renderLead(fake, "", { live: liveHub().value });
      await screen.findByRole("region", { name: "Lead header" });
      await advance(20_000);
      expect(calls(fake.leads[":companyId"].$get)).toBe(1);
    });
  });

  test("a lead payload during a held move is applied on release", async () => {
    await withFakeTimers(async (advance) => {
      const hub = liveHub();
      const fake = liveLead();
      let release: () => void = () => {};
      fake.leads[":companyId"].transitions.$post.mockImplementation(
        () =>
          new Promise((resolve) => {
            release = () => resolve(reply(201, {}));
          }),
      );
      renderLead(fake, "", { live: hub.value });
      const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
      const header = within(await screen.findByRole("region", { name: "Lead header" }));
      await user.click(header.getByRole("button", { name: "Mark contacted" }));
      const dialog = await screen.findByRole("dialog");
      await user.click(within(dialog).getByRole("button", { name: "Mark contacted" }));
      await advance(6500);
      await waitFor(() => expect(fake.leads[":companyId"].transitions.$post).toHaveBeenCalled());
      await hub.deliver(LIVE.lead(ID), { asOf: at(5), data: named("Loman Renamed") });
      expect(screen.queryByRole("heading", { name: "Loman Renamed" })).toBeNull();
      release();
      await advance(100);
      expect(await headerName("Loman Renamed")).toBeTruthy();
    });
  });
});

describe("the log follows its payloads", () => {
  const older = note({ text: "Old call", createdAt: at(-3600) }) as { entry: { id: string } };
  const logOf = (...items: unknown[]) => ({ items, entryCount: items.length, removed: [] });

  test("a new log entry appears at the top of page one and a removed one goes", async () => {
    const hub = liveHub();
    renderLead(liveLead([older]), "", { live: hub.value });
    await screen.findByText("Old call");
    const fresh = note({ text: "Fresh call", createdAt: at(3) });
    await hub.deliver(LIVE.leadLog(ID), {
      asOf: at(5),
      data: { items: [fresh], removed: [], entryCount: 2 },
    });
    const first = await screen.findByText("Fresh call");
    const second = screen.getByText("Old call");
    expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await hub.deliver(LIVE.leadLog(ID), {
      asOf: at(6),
      data: { items: [], removed: [older.entry.id], entryCount: 1 },
    });
    await waitFor(() => {
      if (screen.queryByText("Old call")) throw new Error("Old call is still shown");
    });
    expect(screen.getByText("Fresh call")).toBeTruthy();
  });

  test("a log item older than the loaded pages is ignored while more pages exist", async () => {
    const hub = liveHub();
    const fake = liveLead([older], "c1");
    renderLead(fake, "", { live: hub.value });
    await screen.findByText("Old call");
    const ancient = note({ text: "Ancient call", createdAt: at(-86_400) });
    await hub.deliver(LIVE.leadLog(ID), {
      asOf: at(5),
      data: { items: [ancient], removed: [], entryCount: 2 },
    });
    await settle();
    expect(screen.queryByText("Ancient call")).toBeNull();
  });

  test("a log item older than everything loaded is shown when there are no more pages", async () => {
    const hub = liveHub();
    renderLead(liveLead([older]), "", { live: hub.value });
    await screen.findByText("Old call");
    const ancient = note({ text: "Ancient call", createdAt: at(-86_400) });
    await hub.deliver(LIVE.leadLog(ID), {
      asOf: at(5),
      data: { items: [ancient], removed: [], entryCount: 2 },
    });
    expect(await screen.findByText("Ancient call")).toBeTruthy();
  });

  test("a late-committing log item lands between the loaded items", async () => {
    const hub = liveHub();
    const newer = note({ text: "Newer call", createdAt: at(-60) });
    renderLead(liveLead([newer, older], "c1"), "", { live: hub.value });
    await screen.findByText("Old call");
    const late = note({ text: "Late call", createdAt: at(-1800) });
    await hub.deliver(LIVE.leadLog(ID), {
      asOf: at(5),
      data: { items: [late], removed: [], entryCount: 3 },
    });
    const middle = await screen.findByText("Late call");
    const before = screen.getByText("Newer call");
    const after = screen.getByText("Old call");
    expect(before.compareDocumentPosition(middle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(middle.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  test("a log delta built before the page's newest read is still applied", async () => {
    const hub = liveHub();
    renderLead(liveLead([older]), "", { live: hub.value });
    await screen.findByText("Old call");
    await hub.deliver(LIVE.leadLog(ID), {
      asOf: at(10),
      data: { items: [], removed: [], entryCount: 1 },
    });
    const fresh = note({ text: "Fresh call", createdAt: at(3) });
    await hub.deliver(LIVE.leadLog(ID), {
      asOf: at(5),
      data: { items: [fresh], removed: [], entryCount: 2 },
    });
    expect(await screen.findByText("Fresh call")).toBeTruthy();
  });

  test("a changed entry in a loaded page is replaced by id", async () => {
    const hub = liveHub();
    renderLead(liveLead([older]), "", { live: hub.value });
    await screen.findByText("Old call");
    const edited = { ...older, entry: { ...older.entry, text: "Edited call" } };
    await hub.deliver(LIVE.leadLog(ID), {
      asOf: at(5),
      data: { items: [edited], removed: [], entryCount: 1 },
    });
    expect(await screen.findByText("Edited call")).toBeTruthy();
    expect(screen.queryByText("Old call")).toBeNull();
  });

  test("log payloads during a held move all appear on release, in order", async () => {
    await withFakeTimers(async (advance) => {
      const hub = liveHub();
      const fake = liveLead([older]);
      const read = fake.leads[":companyId"].log.$get;
      let reads = 0;
      fake.leads[":companyId"].log.$get = mock(async (...args: unknown[]) =>
        reads++ === 0
          ? (read as (...a: unknown[]) => Promise<ReturnType<typeof reply>>)(...args)
          : new Promise<never>(() => {}),
      );
      let release: () => void = () => {};
      fake.leads[":companyId"].transitions.$post.mockImplementation(
        () =>
          new Promise((resolve) => {
            release = () => resolve(reply(201, {}));
          }),
      );
      renderLead(fake, "", { live: hub.value });
      const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
      await screen.findByText("Old call");
      const header = within(await screen.findByRole("region", { name: "Lead header" }));
      await user.click(header.getByRole("button", { name: "Mark contacted" }));
      const dialog = await screen.findByRole("dialog");
      await user.click(within(dialog).getByRole("button", { name: "Mark contacted" }));
      await advance(6500);
      await waitFor(() => expect(fake.leads[":companyId"].transitions.$post).toHaveBeenCalled());
      const first = note({ text: "First held call", createdAt: at(3) });
      const second = note({ text: "Second held call", createdAt: at(4) });
      await hub.deliver(LIVE.leadLog(ID), {
        asOf: at(5),
        data: { items: [first], removed: [], entryCount: 2 },
      });
      await hub.deliver(LIVE.leadLog(ID), {
        asOf: at(6),
        data: { items: [second], removed: [], entryCount: 3 },
      });
      expect(screen.queryByText("First held call")).toBeNull();
      release();
      await advance(100);
      expect(await screen.findByText("First held call")).toBeTruthy();
      const later = screen.getByText("Second held call");
      expect(
        later.compareDocumentPosition(screen.getByText("First held call")) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    });
  });

  test("a log payload does not touch the lead", async () => {
    const hub = liveHub();
    const fake = liveLead([older]);
    renderLead(fake, "", { live: hub.value });
    await screen.findByText("Old call");
    await hub.deliver(LIVE.leadLog(ID), { asOf: at(5), data: logOf() });
    await settle();
    expect(calls(fake.leads[":companyId"].$get)).toBe(1);
  });
});

describe("System and Settings follow their payloads", () => {
  const stage = { waiting: 0, running: 0, oldestWaitingSince: null, groups: [] };
  const queueBody = (ready: number) => ({
    stages: { ingest: stage, enrich: stage, fit: stage },
    ready,
    reevaluation: { waiting: 0, oldestWaitingSince: null },
  });
  const pipelinesBody = { items: [], nextCursor: null, totals: { fitting: 7, activeRuns: 0 } };

  test("the Queue view takes queue and pipelines payloads", async () => {
    const hub = liveHub();
    const queryClient = newClient();
    const $get = mock(async () => withAsOf(queueBody(3)));
    renderWithClient(
      <LiveContext.Provider value={hub.value}>
        <Queue />
      </LiveContext.Provider>,
      { pipelines: { queue: { $get } } },
      queryClient,
    );
    await screen.findByText("3 leads ready to review");
    await hub.deliver(LIVE.queue, { asOf: at(5), data: queueBody(9) });
    expect(await screen.findByText("9 leads ready to review")).toBeTruthy();
    await hub.deliver(LIVE.pipelines, { asOf: at(5), data: pipelinesBody });
    expect(queryClient.getQueryData(["pipelines"])).toEqual(pipelinesBody);
    await settle();
    expect(calls($get)).toBe(1);
  });

  const issue = (n: number, title: string) => ({
    id: `6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8a${String(n).padStart(2, "0")}`,
    level: "error",
    source: "job",
    kind: "failed",
    title,
    lastMessage: "boom",
    detail: {},
    count: 1,
    firstSeenAt: at(-60),
    lastSeenAt: at(-30),
    resolvedAt: null,
  });

  test("Issues replaces page one only while one page is loaded", async () => {
    const hub = liveHub();
    const pages = [
      { items: [issue(11, "First problem")], nextCursor: "c1", openCount: 2 },
      { items: [issue(12, "Second problem")], nextCursor: null, openCount: 2 },
    ];
    const $get = mock(async (arg: { query: { cursor?: string } }) =>
      withAsOf(arg.query.cursor ? pages[1] : pages[0]),
    );
    renderWithClient(
      <LiveContext.Provider value={hub.value}>
        <Issues />
      </LiveContext.Provider>,
      { issues: { $get } },
    );
    await screen.findByText("First problem");
    await hub.deliver(LIVE.issues("open"), {
      asOf: at(5),
      data: { items: [issue(11, "First problem, changed")], nextCursor: "c1", openCount: 2 },
    });
    expect(await screen.findByText("First problem, changed")).toBeTruthy();
    expect(calls($get)).toBe(1);

    await userEvent.click(await screen.findByRole("button", { name: /more/i }));
    await screen.findByText("Second problem");
    expect(calls($get)).toBe(2);
    await hub.deliver(LIVE.issues("open"), {
      asOf: at(8),
      data: { items: [issue(11, "First problem, again")], nextCursor: "c1", openCount: 2 },
    });
    await waitFor(() => expect(calls($get)).toBe(4));
  });

  const workerBody = (name: string) => ({
    id: "6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8a31",
    name,
    createdAt: at(-3600),
    lastSeenAt: at(-5),
    revokedAt: null,
    active: true,
    sessions: [],
  });

  test("Workers take their payloads", async () => {
    const hub = liveHub();
    const $get = mock(async () => withAsOf([workerBody("loft")]));
    renderWithClient(
      <LiveContext.Provider value={hub.value}>
        <WorkerNames />
      </LiveContext.Provider>,
      { workers: { $get } },
    );
    await screen.findByText("loft");
    await hub.deliver(LIVE.workers, {
      asOf: at(5),
      data: [workerBody("loft"), workerBody("barn")],
    });
    expect(await screen.findByText("loft,barn")).toBeTruthy();
    await settle();
    expect(calls($get)).toBe(1);
  });

  test("Sources take their payloads", async () => {
    const hub = liveHub();
    const queryClient = newClient();
    const source = (name: string) => ({
      id: ID,
      name,
      kind: "yc",
      config: {},
      filters: {
        maxTeamSize: 50,
        regionsInclude: [],
        regionsExclude: [],
        maxAgeDays: null,
        excludeStatuses: ["inactive"],
      },
      filterVersion: 1,
      weight: 1,
      intervalMinutes: 1440,
      maxNewPerRun: 200,
      enabled: false,
      lastRun: null,
      pendingRun: null,
    });
    const $get = mock(async () => withAsOf([source("YC directory")]));
    renderWithClient(
      <LiveContext.Provider value={hub.value}>
        <SourcesSection />
      </LiveContext.Provider>,
      {
        sources: { $get },
        settings: { blocklist: { $get: mock(async () => reply(200, { domains: [] })) } },
      },
      queryClient,
    );
    await screen.findByText("YC directory");
    await hub.deliver(LIVE.sources, { asOf: at(5), data: [source("YC renamed")] });
    expect(await screen.findByText("YC renamed")).toBeTruthy();
    await settle();
    expect(calls($get)).toBe(1);
  });

  test("a settings message marks Settings stale without refetching", async () => {
    const hub = liveHub();
    const queryClient = newClient();
    const keys = [
      ["settings", "ranking"],
      ["services"],
      ["blocklist"],
      ["sources"],
      ["profiles"],
      ["industries"],
    ];
    for (const key of keys) queryClient.setQueryData(key, { value: 1 });
    const refetches = mock(() => {});
    const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      if (event.type === "updated" && event.action.type === "fetch") refetches();
    });
    renderWithClient(
      <LiveContext.Provider value={hub.value}>
        <SettingsProbe />
      </LiveContext.Provider>,
      {},
      queryClient,
    );
    await hub.deliver(LIVE.settings, { asOf: at(5), data: null });
    for (const key of keys) expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
    expect(refetches).not.toHaveBeenCalled();
    unsubscribe();
    expect(queryClient.getQueryData(WORKERS_KEY)).toBeUndefined();
  });
});
