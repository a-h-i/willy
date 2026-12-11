import { describe, expect, mock, test } from "bun:test";
import { screen, within } from "@testing-library/react";
import { LIVE } from "@willy/shared";
import { reply } from "./helpers";
import { detail, fakeLead, renderLead } from "./lead-fixtures";
import { liveHub } from "./live-helpers";
import { run } from "./run-fixtures";

function leadWithRuns(...pages: unknown[][]) {
  let call = 0;
  const fake = fakeLead([detail()]);
  const read = mock(async (_request?: unknown) =>
    reply(200, pages[Math.min(call++, pages.length - 1)]),
  );
  fake.entities[":type"][":id"].runs.$get = read;
  return { fake, read };
}

describe("the lead's pipeline runs", () => {
  test("lists the company's runs under Pipeline runs", async () => {
    const { fake, read } = leadWithRuns([
      run({ pipelineName: "Find fits", version: 3, state: "waiting", reason: null }),
      run({
        id: "8b2f1d63-4c9f-4e7b-8d22-6f3e5a7b9c09",
        pipelineName: "Enrich",
        version: 1,
        state: "done",
      }),
    ]);
    renderLead(fake);

    const heading = await screen.findByRole("heading", { name: "Pipeline runs" });
    const section = heading.closest("section") as HTMLElement;
    expect(await within(section).findByText("Find fits v3")).toBeTruthy();
    expect(within(section).getByText("Enrich v1")).toBeTruthy();
    expect(read.mock.calls[0]?.[0]).toMatchObject({ param: { type: "company" } });
  });

  test("a company no pipeline has run on says so", async () => {
    const { fake } = leadWithRuns([]);
    renderLead(fake);

    const heading = await screen.findByRole("heading", { name: "Pipeline runs" });
    const section = heading.closest("section") as HTMLElement;
    expect(
      await within(section).findByText("No pipeline has run on this company yet."),
    ).toBeTruthy();
  });

  test("a willy.pipelines message refetches the timeline", async () => {
    const hub = liveHub();
    const { fake, read } = leadWithRuns(
      [run({ pipelineName: "Find fits", state: "running" })],
      [run({ pipelineName: "Find fits", state: "done" })],
    );
    renderLead(fake, "", { live: hub.value });
    await screen.findByText("running");

    await hub.deliver(LIVE.pipelines, { asOf: "2026-12-02T10:00:00.000Z", data: null });

    expect(await screen.findByText("done")).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(2);
  });
});
