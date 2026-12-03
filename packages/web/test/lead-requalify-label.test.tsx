import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { act, cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { detail, fakeLead, renderLead } from "./lead-fixtures";

const scope = globalThis as { jest?: typeof jest };

beforeEach(() => {
  jest.useFakeTimers();
  scope.jest = jest;
});

afterEach(() => {
  delete scope.jest;
  cleanup();
  jest.useRealTimers();
});

test("the queued label clears once the polled lead has no active fit jobs", async () => {
  const fake = fakeLead([
    detail({ activeFitJobs: [] }),
    detail({ activeFitJobs: ["devops"] }),
    detail({ activeFitJobs: [] }),
  ]);
  fake.leads[":companyId"].requalify.$post.mockImplementation(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ queued: 1, skipped: [] }),
  }));
  renderLead(fake);
  const ev = within(await screen.findByRole("region", { name: "Fit evaluation" }));
  const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });

  await user.click(ev.getByRole("button", { name: "Re-qualify" }));
  expect(await ev.findByText("1 queued")).toBeTruthy();
  expect(ev.getByText("re-qualify queued")).toBeTruthy();
  await act(async () => {
    jest.advanceTimersByTime(5000);
  });
  await act(async () => {
    jest.advanceTimersByTime(50);
  });

  expect(ev.queryByText("re-qualify queued")).toBeNull();
  expect(ev.queryByText("1 queued")).toBeNull();
});
