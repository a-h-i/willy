import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LIVE } from "@willy/shared";
import { reply } from "./helpers";
import { detail, fakeLead, ID, renderLead } from "./lead-fixtures";
import { liveHub } from "./live-helpers";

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

test("the queued label clears once a lead payload has no active fit jobs", async () => {
  const fake = fakeLead([
    detail({ activeFitJobs: [] }),
    detail({ activeFitJobs: ["devops"] }),
    detail({ activeFitJobs: [] }),
  ]);
  fake.leads[":companyId"].requalify.$post.mockImplementation(async () =>
    reply(200, { queued: 1, skipped: [] }),
  );
  const hub = liveHub();
  renderLead(fake, "", { live: hub.value });
  const ev = within(await screen.findByRole("region", { name: "Fit evaluation" }));
  const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });

  await user.click(ev.getByRole("button", { name: "Re-qualify" }));
  expect(await ev.findByText("1 queued")).toBeTruthy();
  expect(ev.getByText("re-qualify queued")).toBeTruthy();
  await hub.deliver(LIVE.lead(ID), {
    asOf: new Date().toISOString(),
    data: detail({ activeFitJobs: ["devops"] }),
  });
  expect(ev.getByText("re-qualify queued")).toBeTruthy();
  await hub.deliver(LIVE.lead(ID), {
    asOf: new Date(Date.now() + 1000).toISOString(),
    data: detail({ activeFitJobs: [] }),
  });

  await waitFor(() => {
    if (ev.queryByText("re-qualify queued") || ev.queryByText("1 queued")) throw new Error("shown");
  });
});
