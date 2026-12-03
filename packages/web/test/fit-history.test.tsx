import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  AT,
  contactedLead,
  detail,
  fakeLead,
  fit,
  fitSnapshots,
  leadWithFits,
  renderLead,
  signalCitation,
} from "./lead-fixtures";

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
    expect(header.textContent).toContain("above cutoff 50");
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

  test("a new fit landing while an older one is shown offers a way back to the latest", async () => {
    const snapshots = fitSnapshots(3);
    const { fake } = setup(snapshots);
    const ev = await evidence();
    await ev.findByText(/^1 of 3/);
    await stepOlder(ev, 1);
    expect(ev.queryByRole("button", { name: "New fit" })).toBeNull();
    const newest = fit({
      serviceSlug: "devops",
      seq: 4,
      createdAt: "2026-11-21T10:00:00.000Z",
    }).latest;
    fake.leads[":companyId"].$get.mockImplementation(async () => ({
      ok: true,
      status: 200,
      json: async () => detail({ fits: [{ ...fit({ history: 3 }), latest: newest }] }),
    }));
    window.dispatchEvent(new Event("visibilitychange"));
    await userEvent.setup().click(await ev.findByRole("button", { name: "New fit" }));
    expect(await ev.findByText(/^1 of 4/)).toBeTruthy();
  });

  test("no card shows a lead's rank or list position", async () => {
    setup(fitSnapshots(3));
    const ev = await evidence();
    await ev.findByText(/^1 of 3/);
    expect(ev.queryByText(/rank|#\d/i)).toBeNull();
  });
});
