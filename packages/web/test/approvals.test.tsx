import { describe, expect, mock, test } from "bun:test";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LIVE } from "@willy/shared";
import type { Approval, Approvals } from "@willy/shared/engine";
import { LiveContext } from "../src/live/subscriptions";
import { ApprovalsScreen } from "../src/routes/approvals";
import { renderWithClient, reply } from "./helpers";
import { liveHub } from "./live-helpers";
import { COMPANY_ID, PIPELINE_ID, RUN_ID } from "./run-fixtures";

const QUESTION = "Send the intro to Acme Robotics?";

const approval = (over: Partial<Approval> = {}): Approval => ({
  runId: RUN_ID,
  nodeId: "gate",
  question: QUESTION,
  pipelineId: PIPELINE_ID,
  pipelineName: "Outreach",
  version: 2,
  entity: { type: "company", id: COMPANY_ID, name: "Acme Robotics" },
  heldSince: new Date(Date.now() - 3 * 3_600_000).toISOString(),
  ...over,
});

function fakeApprovals(lists: Approvals[], decision = () => reply(200, {})) {
  let call = 0;
  const list = mock(async () => reply(200, lists[Math.min(call++, lists.length - 1)]));
  const decide = mock(async (_request?: unknown) => decision());
  return {
    list,
    decide,
    approvals: { $get: list },
    runs: { ":id": { nodes: { ":nodeId": { decision: { $post: decide } } } } },
  };
}

function renderApprovals(fake: object, hub = liveHub()) {
  const root = createRootRoute();
  const page = createRoute({
    getParentRoute: () => root,
    path: "/approvals",
    component: ApprovalsScreen,
  });
  const lead = createRoute({
    getParentRoute: () => root,
    path: "/leads/$id",
    component: () => <p>lead page</p>,
  });
  const router = createRouter({
    routeTree: root.addChildren([page, lead]),
    history: createMemoryHistory({ initialEntries: ["/approvals"] }),
  });
  renderWithClient(
    <LiveContext.Provider value={hub.value}>
      <RouterProvider router={router} />
    </LiveContext.Provider>,
    fake,
  );
  return { hub };
}

const one = (over: Partial<Approval> = {}): Approvals => ({ items: [approval(over)], total: 1 });
const none: Approvals = { items: [], total: 0 };

describe("the Approvals page", () => {
  test("lists each approval with its question, company, pipeline and how long it waits, and the total", async () => {
    renderApprovals(fakeApprovals([one()]));

    expect(await screen.findByText(QUESTION)).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1, name: "Approvals" })).toBeTruthy();
    expect(screen.getByText("1 waiting")).toBeTruthy();
    const link = screen.getByRole("link", { name: "Acme Robotics" });
    expect(link.getAttribute("href")).toBe(`/leads/${COMPANY_ID}`);
    expect(screen.getByText("Outreach v2")).toBeTruthy();
    expect(screen.getByText("held 3h ago")).toBeTruthy();
  });

  test("says how many it shows when more wait than it lists", async () => {
    renderApprovals(fakeApprovals([{ items: [approval()], total: 120 }]));
    expect(await screen.findByText("120 waiting, oldest 1 shown")).toBeTruthy();
  });

  test("says so when nothing waits", async () => {
    renderApprovals(fakeApprovals([none]));
    expect(await screen.findByText("Nothing waits for a decision.")).toBeTruthy();
  });

  test("Approve decides the approval and the list refetches without it", async () => {
    const fake = fakeApprovals([one(), none]);
    renderApprovals(fake);

    await userEvent
      .setup()
      .click(await screen.findByRole("button", { name: `Approve ${QUESTION}` }));

    await waitFor(() => expect(fake.decide).toHaveBeenCalledTimes(1));
    expect(fake.decide.mock.calls[0]?.[0]).toEqual({
      param: { id: RUN_ID, nodeId: "gate" },
      json: { decision: "approve" },
    });
    await waitFor(() => expect(screen.queryByText(QUESTION)?.textContent).toBeUndefined());
  });

  test("Reject asks for an optional note and sends it", async () => {
    const fake = fakeApprovals([one(), none]);
    renderApprovals(fake);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: `Reject ${QUESTION}` }));
    const dialog = await screen.findByRole("dialog", { name: "Reject this approval?" });
    await user.type(within(dialog).getByLabelText("Note (optional)"), "Not this quarter");
    await user.click(within(dialog).getByRole("button", { name: "Reject" }));

    await waitFor(() => expect(fake.decide).toHaveBeenCalledTimes(1));
    expect(fake.decide.mock.calls[0]?.[0]).toEqual({
      param: { id: RUN_ID, nodeId: "gate" },
      json: { decision: "reject", note: "Not this quarter" },
    });
  });

  test("Reject without a note sends none", async () => {
    const fake = fakeApprovals([one(), none]);
    renderApprovals(fake);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: `Reject ${QUESTION}` }));
    const dialog = await screen.findByRole("dialog", { name: "Reject this approval?" });
    await user.click(within(dialog).getByRole("button", { name: "Reject" }));

    await waitFor(() => expect(fake.decide).toHaveBeenCalledTimes(1));
    expect(fake.decide.mock.calls[0]?.[0]).toEqual({
      param: { id: RUN_ID, nodeId: "gate" },
      json: { decision: "reject" },
    });
  });

  test("an approval no longer waiting says so", async () => {
    const fake = fakeApprovals([one()], () => reply(409, { error: "not_waiting" }));
    renderApprovals(fake);

    await userEvent
      .setup()
      .click(await screen.findByRole("button", { name: `Approve ${QUESTION}` }));

    expect(
      await screen.findByText("This approval was already decided or its run stopped."),
    ).toBeTruthy();
  });

  test("a willy.pipelines message refetches the list", async () => {
    const fake = fakeApprovals([none, one()]);
    const { hub } = renderApprovals(fake);
    await screen.findByText("Nothing waits for a decision.");

    await hub.deliver(LIVE.pipelines, { asOf: "2026-12-02T10:00:00.000Z", data: null });

    expect(await screen.findByText(QUESTION)).toBeTruthy();
  });
});
