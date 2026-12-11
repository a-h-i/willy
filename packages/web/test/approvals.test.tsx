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
const APPROVE = `Approve ${QUESTION} for Acme Robotics`;
const REJECT = `Reject ${QUESTION} for Acme Robotics`;
const RUN_B = "a0000000-0000-4000-8000-000000000002";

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
  const list = mock(async (_request?: unknown) =>
    reply(200, lists[Math.min(call++, lists.length - 1)]),
  );
  const decide = mock(async (_request?: unknown) => decision());
  return {
    list,
    decide,
    approvals: { $get: list },
    runs: { ":id": { nodes: { ":nodeId": { decision: { $post: decide } } } } },
  };
}

function renderApprovals(fake: object, hub = liveHub(), at = "/approvals") {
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
  const pipeline = createRoute({
    getParentRoute: () => root,
    path: "/pipelines/$id",
    component: () => <p>pipeline page</p>,
  });
  const router = createRouter({
    routeTree: root.addChildren([page, lead, pipeline]),
    history: createMemoryHistory({ initialEntries: [at] }),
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
    const pipeline = screen.getByRole("link", { name: "Outreach v2" });
    expect(pipeline.getAttribute("href")).toBe(
      `/pipelines/${PIPELINE_ID}?version=2&node=gate&nodeState=waiting`,
    );
    expect(screen.getByText("held 3h ago")).toBeTruthy();
  });

  test("with a run and node in the address it asks for only those and links to all approvals", async () => {
    const fake = fakeApprovals([one()]);
    renderApprovals(fake, liveHub(), `/approvals?run=${RUN_ID}&node=gate`);

    expect(await screen.findByText(QUESTION)).toBeTruthy();
    expect(fake.list.mock.calls[0]).toEqual([{ query: { runId: RUN_ID, nodeId: "gate" } }]);
    const all = screen.getByRole("link", { name: "Show all approvals" });
    expect(all.getAttribute("href")).toBe("/approvals");
  });

  test("without a run in the address it asks for every approval and shows no Show all link", async () => {
    const fake = fakeApprovals([one()]);
    renderApprovals(fake);

    expect(await screen.findByText(QUESTION)).toBeTruthy();
    expect(fake.list.mock.calls[0]).toEqual([{ query: {} }]);
    expect(screen.queryByRole("link", { name: "Show all approvals" })?.textContent).toBeUndefined();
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

    await userEvent.setup().click(await screen.findByRole("button", { name: APPROVE }));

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

    await user.click(await screen.findByRole("button", { name: REJECT }));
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

    await user.click(await screen.findByRole("button", { name: REJECT }));
    const dialog = await screen.findByRole("dialog", { name: "Reject this approval?" });
    await user.click(within(dialog).getByRole("button", { name: "Reject" }));

    await waitFor(() => expect(fake.decide).toHaveBeenCalledTimes(1));
    expect(fake.decide.mock.calls[0]?.[0]).toEqual({
      param: { id: RUN_ID, nodeId: "gate" },
      json: { decision: "reject" },
    });
  });

  test("an approval no longer waiting says so after the list drops it", async () => {
    const fake = fakeApprovals([one(), none], () => reply(409, { error: "not_waiting" }));
    renderApprovals(fake);

    await userEvent.setup().click(await screen.findByRole("button", { name: APPROVE }));

    const gone = `"${QUESTION}" was already decided or its run stopped.`;
    expect(await screen.findByText(gone)).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: APPROVE })?.textContent).toBeUndefined(),
    );
    expect(screen.getByText(gone)).toBeTruthy();
  });

  test("names each approval's buttons with its company, or no company", async () => {
    renderApprovals(
      fakeApprovals([{ items: [approval(), approval({ runId: RUN_B, entity: null })], total: 2 }]),
    );
    expect(await screen.findByRole("button", { name: APPROVE })).toBeTruthy();
    expect(screen.getByRole("button", { name: `Approve ${QUESTION} for no company` })).toBeTruthy();
  });

  test("a cancelled note is gone when Reject opens again", async () => {
    renderApprovals(fakeApprovals([one()]));
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: REJECT }));
    let dialog = await screen.findByRole("dialog", { name: "Reject this approval?" });
    await user.type(within(dialog).getByLabelText("Note (optional)"), "draft");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")?.textContent).toBeUndefined());

    await user.click(screen.getByRole("button", { name: REJECT }));
    dialog = await screen.findByRole("dialog", { name: "Reject this approval?" });
    const note = within(dialog).getByLabelText("Note (optional)") as HTMLTextAreaElement;
    expect(note.value).toBe("");
  });

  test("a willy.pipelines message refetches the list", async () => {
    const fake = fakeApprovals([none, one()]);
    const { hub } = renderApprovals(fake);
    await screen.findByText("Nothing waits for a decision.");

    await hub.deliver(LIVE.pipelines, { asOf: "2026-12-02T10:00:00.000Z", data: null });

    expect(await screen.findByText(QUESTION)).toBeTruthy();
  });
});
