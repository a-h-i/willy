import { describe, expect, jest, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LIVE } from "@willy/shared";
import { reply } from "./helpers";
import {
  AT,
  contactedLead,
  detail,
  fakeLead,
  fitSnapshots,
  ID,
  leadWithFits,
  renderLead,
  signalCitation,
  withFakeTimers,
} from "./lead-fixtures";
import { liveHub } from "./live-helpers";

const evidence = async () => within(await screen.findByRole("region", { name: "Fit evaluation" }));

const open = (ev: ReturnType<typeof within>) => ev.getByRole("button", { name: "Older fit" });
const newer = (ev: ReturnType<typeof within>) => ev.getByRole("button", { name: "Newer fit" });

function setup(snapshots: ReturnType<typeof fitSnapshots>, lead = leadWithFits(snapshots)) {
  const fake = fakeLead([lead], undefined, undefined, { devops: snapshots });
  const get = fake.leads[":companyId"].fits[":serviceSlug"].$get;
  const offsets = () =>
    get.mock.calls.map((c) =>
      Number((c[0] as unknown as { query: { offset: string } }).query.offset),
    );
  renderLead(fake);
  return { fake, offsets };
}

async function stepOlder(ev: ReturnType<typeof within>, times: number) {
  const user = userEvent.setup();
  for (let i = 0; i < times; i++) {
    await waitFor(() => expect((open(ev) as HTMLButtonElement).disabled).toBe(false));
    await user.click(open(ev));
  }
}

describe("fit history", () => {
  test('a card opens on the latest fit with "1 of 3" and its date', async () => {
    setup(fitSnapshots(3));
    const ev = await evidence();
    expect(await ev.findByText(/^1 of 3 · 20 Nov, \d\d:\d\d/)).toBeTruthy();
    expect(ev.getByText("first fit")).toBeTruthy();
  });

  test('Older shows the second fit and "2 of 3"; Newer is disabled on the latest and Older on the oldest', async () => {
    setup(fitSnapshots(3));
    const ev = await evidence();
    const user = userEvent.setup();
    await ev.findByText(/^1 of 3/);
    expect((newer(ev) as HTMLButtonElement).disabled).toBe(true);
    await stepOlder(ev, 1);
    expect(ev.getByText(/^2 of 3 ·/)).toBeTruthy();
    expect(ev.getByText("Reason 2.")).toBeTruthy();
    await stepOlder(ev, 1);
    expect(ev.getByText(/^3 of 3 ·/)).toBeTruthy();
    expect((open(ev) as HTMLButtonElement).disabled).toBe(true);
    await user.click(newer(ev));
    expect(ev.getByText(/^2 of 3 ·/)).toBeTruthy();
  });

  test("a past fit has no wrong? control; Re-qualify stays, once, even with every card closed", async () => {
    const snapshots = fitSnapshots(2, () => ({
      rationale: [{ text: "Hosts on Vercel.", citations: [signalCitation()], uncited: false }],
    }));
    setup(snapshots);
    const ev = await evidence();
    await ev.findByText(/^1 of 2/);
    expect(ev.getByRole("button", { name: "Re-qualify" })).toBeTruthy();
    await userEvent.setup().click(ev.getByRole("button", { name: /Hosting Vercel/ }));
    expect(ev.getByRole("button", { name: /as wrong/ })).toBeTruthy();

    await stepOlder(ev, 1);
    expect(ev.getAllByRole("button", { name: "Re-qualify" })).toHaveLength(1);
    await userEvent.setup().click(ev.getByRole("button", { name: /Hosting Vercel/ }));
    expect(ev.queryByRole("button", { name: /as wrong/ })).toBeNull();
    await userEvent.setup().click(ev.getByRole("button", { name: /DevOps/ }));
    expect(ev.getAllByRole("button", { name: "Re-qualify" })).toHaveLength(1);
  });

  test("a past fit's caption speaks of the snapshot, not of the lead's status", async () => {
    setup(fitSnapshots(2));
    const ev = await evidence();
    await ev.findByText(/^1 of 2/);
    await stepOlder(ev, 1);
    const header = ev.getByRole("button", { name: /DevOps/ });
    expect(header.textContent).toContain("past fit");
    expect(header.textContent).not.toContain("ready");
  });

  test("the fit's chips and rule matches come from the shown fit, not the latest", async () => {
    const rules = (label: string) => ({
      score: 30,
      threshold: 25,
      passed: true,
      disqualified: false,
      matches: [
        {
          ruleId: label,
          label,
          points: 20,
          disqualify: false,
          signals: [],
          checked: [],
        },
      ],
      misses: [],
    });
    const snapshots = fitSnapshots(2, (i) => ({
      rationale: [{ text: i === 0 ? "New reason." : "Old reason.", citations: [], uncited: true }],
      rules: rules(i === 0 ? "Runs Kubernetes" : "Uses Terraform"),
    }));
    setup(snapshots);
    const ev = await evidence();
    await ev.findByText("Runs Kubernetes");
    expect(ev.getByText("New reason.")).toBeTruthy();
    await stepOlder(ev, 1);
    expect(ev.getByText("Old reason.")).toBeTruthy();
    expect(ev.getByText("Uses Terraform")).toBeTruthy();
    expect(ev.queryByText("Runs Kubernetes")).toBeNull();
    expect(ev.queryByText("New reason.")).toBeNull();
  });

  test("stepping to the 11th fit of 45 requests offset 20, and not before", async () => {
    const { offsets } = setup(fitSnapshots(45));
    const ev = await evidence();
    await ev.findByText(/^1 of 45/);
    await stepOlder(ev, 9);
    await ev.findByText(/^10 of 45/);
    expect(offsets()).toEqual([0]);
    await stepOlder(ev, 1);
    await waitFor(() => expect(offsets()).toEqual([0, 20]));
  });

  test("the 31st of 45 requests offset 40", async () => {
    const { offsets } = setup(fitSnapshots(45));
    const ev = await evidence();
    await ev.findByText(/^1 of 45/);
    await stepOlder(ev, 30);
    await waitFor(() => expect(offsets()).toEqual([0, 20, 40]));
    await ev.findByText(/^31 of 45/);
  });

  test("a service with exactly 20 fits never requests a second page", async () => {
    const { offsets } = setup(fitSnapshots(20));
    const ev = await evidence();
    await ev.findByText(/^1 of 20/);
    await stepOlder(ev, 19);
    await ev.findByText(/^20 of 20/);
    expect(offsets()).toEqual([0]);
  });

  test("a service with 21 fits steps to the 21st", async () => {
    setup(fitSnapshots(21));
    const ev = await evidence();
    await ev.findByText(/^1 of 21/);
    await stepOlder(ev, 20);
    expect(await ev.findByText(/^21 of 21/)).toBeTruthy();
    expect((open(ev) as HTMLButtonElement).disabled).toBe(true);
  });

  test('a service with rules and no fit says "No fits yet" and has no arrows', async () => {
    renderLead(
      fakeLead([
        detail({
          fits: [],
          topService: null,
          evaluations: [
            {
              serviceSlug: "sec",
              serviceName: "Security",
              score: 30,
              threshold: 25,
              passed: true,
              disqualified: false,
              matches: [],
              misses: [],
            },
          ],
        }),
      ]),
    );
    const ev = await evidence();
    await userEvent.setup().click(ev.getByRole("button", { name: /Security/ }));
    expect(ev.getByText("No fits yet")).toBeTruthy();
    expect(ev.queryByRole("button", { name: "Older fit" })).toBeNull();
    expect(ev.queryByText(/ of \d+ ·/)).toBeNull();
  });

  test('a grandfathered fit shows "from before fit history" and its rule score without rule matches', async () => {
    setup(fitSnapshots(1, () => ({ trigger: "grandfathered", rules: null, ruleScore: 30 })));
    const ev = await evidence();
    expect(await ev.findByText("from before fit history")).toBeTruthy();
    expect(ev.getByText(/rules score 30/)).toBeTruthy();
    expect(ev.queryByText("Rule matches")).toBeNull();
  });

  test('the fit current when the lead was contacted shows "current when contacted" with the date, twice when contacted twice', async () => {
    const snapshots = fitSnapshots(2, (i) =>
      i === 1 ? { contactedAt: [AT, "2026-11-25T09:00:00.000Z"] } : {},
    );
    setup(snapshots, contactedLead({ fits: [leadWithFits(snapshots).fits[0]] }));
    const ev = await evidence();
    await ev.findByText(/^1 of 2/);
    expect(ev.queryByText(/current when contacted/)).toBeNull();
    await stepOlder(ev, 1);
    expect(ev.getByText("current when contacted · 20 Nov")).toBeTruthy();
    expect(ev.getByText("current when contacted · 25 Nov")).toBeTruthy();
  });

  test("no card shows a lead's rank or list position", async () => {
    setup(fitSnapshots(3));
    const ev = await evidence();
    await ev.findByText(/^1 of 3/);
    expect(ev.queryByText(/rank|#\d/i)).toBeNull();
  });
});

describe("fits landing", () => {
  /** A lead whose service's fits are `state.snaps`, followed through live payloads while `state.jobs` says a fit is on its way. */
  function landing(count: number) {
    const state = { snaps: fitSnapshots(count), jobs: ["devops"] };
    const leadNow = () => ({ ...leadWithFits(state.snaps), activeFitJobs: state.jobs });
    const fake = fakeLead([leadNow()], undefined, undefined, { devops: state.snaps });
    fake.leads[":companyId"].$get.mockImplementation(async () => reply(200, leadNow()));
    fake.leads[":companyId"].fits[":serviceSlug"].$get.mockImplementation((r: unknown) => {
      const { query } = r as { query: Record<string, string> };
      const offset = Number(query.offset);
      return Promise.resolve(
        reply(200, {
          total: state.snaps.length,
          offset,
          items: state.snaps.slice(offset, offset + Number(query.limit)),
        }),
      );
    });
    const hub = liveHub();
    const push = () =>
      hub.deliver(LIVE.lead(ID), {
        asOf: new Date().toISOString(),
        data: leadNow(),
      });
    const land = (count: number) => {
      state.snaps = fitSnapshots(count);
      state.jobs = [];
      return push();
    };
    renderLead(fake, "", { live: hub.value });
    const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
    return { state, land, push, user, fake };
  }

  const older = async (
    ev: ReturnType<typeof within>,
    user: ReturnType<typeof userEvent.setup>,
    n: number,
  ) => {
    for (let i = 0; i < n; i++) {
      await waitFor(() => expect((open(ev) as HTMLButtonElement).disabled).toBe(false));
      await user.click(open(ev));
    }
  };

  test("a new fit landing while the latest is shown replaces it without a chip", async () => {
    await withFakeTimers(async () => {
      const { land } = landing(3);
      const ev = await evidence();
      await ev.findByText(/^1 of 3/);
      await land(4);
      expect(await ev.findByText(/^1 of 4/)).toBeTruthy();
      expect(ev.getByText("Reason 4.")).toBeTruthy();
      expect(ev.queryByRole("button", { name: "New fit" })).toBeNull();
    });
  });

  test('a new fit landing while fit 3 of 7 is shown keeps that fit on screen as "4 of 8" and shows a New fit chip', async () => {
    await withFakeTimers(async () => {
      const { land, user } = landing(7);
      const ev = await evidence();
      await ev.findByText(/^1 of 7/);
      await older(ev, user, 2);
      await ev.findByText(/^3 of 7/);
      expect(ev.getByText("Reason 5.")).toBeTruthy();
      await land(8);
      expect(await ev.findByText(/^4 of 8/)).toBeTruthy();
      expect(ev.getByText("Reason 5.")).toBeTruthy();
      expect(ev.getByRole("button", { name: "New fit" })).toBeTruthy();
    });
  });

  test('pressing New fit shows the latest as "1 of 8" and removes the chip', async () => {
    await withFakeTimers(async () => {
      const { land, user } = landing(7);
      const ev = await evidence();
      await ev.findByText(/^1 of 7/);
      await older(ev, user, 2);
      await land(8);
      await user.click(await ev.findByRole("button", { name: "New fit" }));
      expect(await ev.findByText(/^1 of 8/)).toBeTruthy();
      expect(ev.getByText("Reason 8.")).toBeTruthy();
      expect(ev.queryByRole("button", { name: "New fit" })).toBeNull();
    });
  });

  test("a fit landing while the oldest of exactly 20 is shown keeps that fit on screen", async () => {
    await withFakeTimers(async () => {
      const { land, user } = landing(20);
      const ev = await evidence();
      await ev.findByText(/^1 of 20/);
      await older(ev, user, 19);
      await ev.findByText(/^20 of 20/);
      expect(ev.getByText("Reason 1.")).toBeTruthy();
      await land(21);
      expect(await ev.findByText(/^21 of 21/)).toBeTruthy();
      expect(ev.getByText("Reason 1.")).toBeTruthy();
      expect(ev.getByRole("button", { name: "New fit" })).toBeTruthy();
    });
  });

  test("Older on the last loaded fit fetches the next page, then is disabled at the end", async () => {
    await withFakeTimers(async () => {
      const { land, user, fake } = landing(20);
      const ev = await evidence();
      await ev.findByText(/^1 of 20/);
      await older(ev, user, 19);
      await land(21);
      await ev.findByText(/^21 of 21/);
      expect((open(ev) as HTMLButtonElement).disabled).toBe(false);
      await user.click(open(ev));
      const offsets = () =>
        fake.leads[":companyId"].fits[":serviceSlug"].$get.mock.calls.map((c) =>
          Number((c[0] as unknown as { query: { offset: string } }).query.offset),
        );
      await waitFor(() => expect(offsets()).toContain(20));
      await waitFor(() => expect((open(ev) as HTMLButtonElement).disabled).toBe(true));
      expect(ev.getByText(/^21 of 21/)).toBeTruthy();
    });
  });

  test("a failed next-page fetch leaves Older enabled and the click retries", async () => {
    await withFakeTimers(async (advance) => {
      const { land, user, fake } = landing(20);
      const ev = await evidence();
      await ev.findByText(/^1 of 20/);
      await older(ev, user, 19);
      await land(21);
      await ev.findByText(/^21 of 21/);
      const get = fake.leads[":companyId"].fits[":serviceSlug"].$get;
      const real = get.getMockImplementation();
      get.mockImplementationOnce(() => Promise.resolve(reply(500, {})));
      await user.click(open(ev));
      await advance(5000);
      expect((open(ev) as HTMLButtonElement).disabled).toBe(false);
      if (real) get.mockImplementation(real);
      await user.click(open(ev));
      await waitFor(() => expect((open(ev) as HTMLButtonElement).disabled).toBe(true));
    });
  });

  test("two fits landing between polls leave none out when stepping back through them", async () => {
    await withFakeTimers(async () => {
      const { land, user } = landing(5);
      const ev = await evidence();
      await ev.findByText(/^1 of 5/);
      await older(ev, user, 1);
      await land(7);
      expect(await ev.findByText(/^4 of 7/)).toBeTruthy();
      expect(ev.getByText("Reason 4.")).toBeTruthy();
      await user.click(newer(ev));
      expect(await ev.findByText("Reason 5.")).toBeTruthy();
      await user.click(newer(ev));
      expect(await ev.findByText("Reason 6.")).toBeTruthy();
    });
  });

  test("a fit landing between page one and page two leaves no duplicate and the counts right", async () => {
    await withFakeTimers(async () => {
      const { state, land, user } = landing(45);
      const ev = await evidence();
      await ev.findByText(/^1 of 45/);
      await older(ev, user, 9);
      await ev.findByText(/^10 of 45/);
      state.snaps = fitSnapshots(46);
      await older(ev, user, 1);
      await ev.findByText(/^11 of 45/);
      await land(46);
      await ev.findByText(/^12 of 46/);
      const seen = new Set<string>();
      for (let i = 0; i < 34; i++) {
        await waitFor(() => expect((open(ev) as HTMLButtonElement).disabled).toBe(false));
        await user.click(open(ev));
        const reason = ev.getByText(/^Reason \d+\.$/).textContent as string;
        expect(seen.has(reason)).toBe(false);
        seen.add(reason);
      }
      expect(await ev.findByText(/^46 of 46/)).toBeTruthy();
      expect(ev.getByText("Reason 1.")).toBeTruthy();
    });
  });

  test('a first fit landing turns a rules-only card into a fit card "1 of 1"', async () => {
    await withFakeTimers(async () => {
      const state = {
        lead: detail({
          fits: [],
          topService: null,
          activeFitJobs: ["devops"],
          evaluations: [
            {
              serviceSlug: "devops",
              serviceName: "DevOps",
              score: 30,
              threshold: 25,
              passed: true,
              disqualified: false,
              matches: [],
              misses: [],
            },
          ],
        }),
      };
      const snaps = fitSnapshots(1);
      const fake = fakeLead([state.lead], undefined, undefined, { devops: snaps });
      fake.leads[":companyId"].$get.mockImplementation(async () => reply(200, state.lead));
      const hub = liveHub();
      renderLead(fake, "", { live: hub.value });
      const ev = await evidence();
      await userEvent
        .setup({ advanceTimers: jest.advanceTimersByTime })
        .click(await ev.findByRole("button", { name: /DevOps/ }));
      expect(await ev.findByText("No fits yet")).toBeTruthy();
      state.lead = leadWithFits(snaps);
      await hub.deliver(LIVE.lead(ID), {
        asOf: new Date().toISOString(),
        data: state.lead,
      });
      expect(await ev.findByText(/^1 of 1 ·/)).toBeTruthy();
      expect(ev.queryByText("No fits yet")).toBeNull();
    });
  });

  test('a flag on the latest fit shows the flagged copy as "1 of N+1" without a chip', async () => {
    await withFakeTimers(async (advance) => {
      const { state, push, fake } = landing(3);
      const ev = await evidence();
      await ev.findByText(/^1 of 3/);
      state.snaps = fitSnapshots(4, (i) => (i === 0 ? { trigger: "signal_flagged" } : {}));
      state.jobs = [];
      await push();
      expect(await ev.findByText(/^1 of 4/)).toBeTruthy();
      expect(ev.getByText("signal flagged")).toBeTruthy();
      const calls = fake.leads[":companyId"].$get.mock.calls.length;
      await advance(15_000);
      expect(fake.leads[":companyId"].$get.mock.calls.length).toBe(calls);
      expect(ev.queryByRole("button", { name: "New fit" })).toBeNull();
    });
  });
});
