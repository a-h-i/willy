import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LIVE } from "@willy/shared";
import { reply } from "./helpers";
import { detail, fakeLead, ID, renderLead } from "./lead-fixtures";
import { liveHub } from "./live-helpers";

const EVIDENCE = "9c1c2b0e-1d6a-4a7e-9a55-0d0c2f4b00";

const finding = (n: number, over: Record<string, unknown> = {}) => ({
  evidenceId: `${EVIDENCE}${String(n).padStart(2, "0")}`,
  kind: "wikidata.team_size",
  value: { count: 40 },
  source: { url: "https://www.wikidata.org/wiki/Q1" },
  seenAt: "2026-12-01T09:00:00.000Z",
  sourceKind: "step",
  by: null,
  ...over,
});

const teamSize = (over: Record<string, unknown> = {}) => ({
  kind: "fact.team_size",
  combined: false,
  current: finding(1),
  flagged: [],
  ...over,
});

function leadWithFacts(...pages: unknown[][]) {
  let call = 0;
  const fake = fakeLead([detail()]);
  fake.entities.company[":id"].facts.$get.mockImplementation(async () =>
    reply(200, { facts: pages[Math.min(call++, pages.length - 1)] }),
  );
  return fake;
}

const section = async () => {
  const heading = await screen.findByRole("heading", { name: "Facts" });
  return within(heading.closest("section") as HTMLElement);
};

const lastJson = (fn: { mock: { calls: unknown[][] } }) =>
  (fn.mock.calls.at(-1)?.[0] as { json?: unknown } | undefined)?.json;

describe("the lead's facts", () => {
  test("list each fact with its value, where it came from and who entered it", async () => {
    renderLead(
      leadWithFacts([
        teamSize(),
        {
          kind: "fact.founded",
          combined: false,
          current: finding(2, {
            kind: "fact.founded",
            value: 1999,
            source: {},
            sourceKind: "user",
            by: { id: ID, name: "Linda Loman" },
          }),
          flagged: [],
        },
      ]),
    );
    const facts = await section();

    const team = (await facts.findByText("fact.team_size")).closest("li") as HTMLElement;
    expect(within(team).getByText("count: 40")).toBeTruthy();
    expect(
      within(team).getByRole("link", { name: "https://www.wikidata.org/wiki/Q1" }),
    ).toBeTruthy();
    const founded = facts.getByText("fact.founded").closest("li") as HTMLElement;
    expect(within(founded).getByText("1999")).toBeTruthy();
    expect(within(founded).getByText("entered by Linda Loman")).toBeTruthy();
  });

  test("a research brief written without a web search says so", async () => {
    renderLead(
      leadWithFacts([
        {
          kind: "research.brief",
          combined: false,
          current: finding(1, {
            kind: "research.brief",
            value: { markdown: "Brief 1", sources: [], searched: false },
          }),
          flagged: [],
        },
      ]),
    );
    const facts = await section();
    const row = (await facts.findByText("Brief 1")).closest("li") as HTMLElement;
    expect(within(row).getByText("written without web search")).toBeTruthy();
  });

  test("a searched research brief carries no such note", async () => {
    renderLead(
      leadWithFacts([
        {
          kind: "research.brief",
          combined: false,
          current: finding(1, {
            kind: "research.brief",
            value: { markdown: "Brief", sources: [], searched: true },
          }),
          flagged: [],
        },
      ]),
    );
    const facts = await section();
    await facts.findByText("Brief");
    expect(facts.queryByText("written without web search")).toBeNull();
  });

  test("values read as plain text: lists joined, objects as key: value, empty facts folded into one line until shown", async () => {
    renderLead(
      leadWithFacts([
        teamSize({ kind: "dns.cname_target", current: finding(1, { value: { items: [] } }) }),
        teamSize({ kind: "http.cdn", current: finding(2, { value: ["cloudflare", "fastly"] }) }),
        teamSize({
          kind: "fact.hq",
          current: finding(3, { value: { city: "Berlin", zip: "", tags: [], size: 40 } }),
        }),
        teamSize({
          kind: "dns.mx",
          current: finding(4, { value: { items: ["a.example", "b.example"] } }),
        }),
      ]),
    );
    const facts = await section();
    const row = (kind: string) => facts.getByText(kind).closest("li") as HTMLElement;

    expect(await facts.findByText("Empty: dns.cname_target")).toBeTruthy();
    expect(within(row("http.cdn")).getByText("cloudflare, fastly")).toBeTruthy();
    expect(within(row("fact.hq")).getByText("city: Berlin, size: 40")).toBeTruthy();
    expect(within(row("dns.mx")).getByText("a.example, b.example")).toBeTruthy();
    await userEvent.click(facts.getByRole("button", { name: "Show empty" }));
    expect(within(row("dns.cname_target")).getByText("empty")).toBeTruthy();
  });

  test("a company with no facts says so", async () => {
    renderLead(leadWithFacts([]));
    const facts = await section();
    expect(await facts.findByText("Nothing is known about this company yet.")).toBeTruthy();
  });

  test("a failed read says so", async () => {
    const fake = fakeLead([detail()]);
    fake.entities.company[":id"].facts.$get.mockImplementation(async () => reply(500, {}));
    renderLead(fake);
    const facts = await section();
    expect(await facts.findByText("Could not load the facts.")).toBeTruthy();
  });

  test("Flag flags the finding shown and reads the facts again", async () => {
    const fake = leadWithFacts([teamSize()], [teamSize({ current: null, flagged: [finding(1)] })]);
    renderLead(fake);
    const facts = await section();

    await userEvent
      .setup()
      .click(await facts.findByRole("button", { name: "Flag fact.team_size" }));

    expect(await facts.findByText("No current value")).toBeTruthy();
    expect(fake.evidence[":id"].flag.$put.mock.calls[0]?.[0]).toEqual({
      param: { id: finding(1).evidenceId },
    });
    expect(facts.getByText("flagged")).toBeTruthy();
  });

  test("Unflag restores a flagged finding", async () => {
    const fake = leadWithFacts([teamSize({ current: null, flagged: [finding(1)] })], [teamSize()]);
    renderLead(fake);
    const facts = await section();

    await userEvent
      .setup()
      .click(await facts.findByRole("button", { name: "Unflag wikidata.team_size seen 1 Dec" }));

    await waitFor(() => expect(facts.queryByText("No current value")?.textContent).toBeUndefined());
    expect(fake.evidence[":id"].flag.$delete.mock.calls[0]?.[0]).toEqual({
      param: { id: finding(1).evidenceId },
    });
  });

  test("a flag the API refuses is announced", async () => {
    const fake = leadWithFacts([teamSize()]);
    fake.evidence[":id"].flag.$put.mockImplementation(async () => reply(500, {}));
    renderLead(fake);
    const facts = await section();

    await userEvent
      .setup()
      .click(await facts.findByRole("button", { name: "Flag fact.team_size" }));

    expect((await facts.findByRole("alert")).textContent).toContain("Could not flag the finding.");
  });

  test("Correct opens the value as JSON and saves the correction with its source", async () => {
    const fake = leadWithFacts([teamSize()], [teamSize({ current: finding(3, { value: 55 }) })]);
    renderLead(fake);
    const facts = await section();
    const user = userEvent.setup();

    await user.click(await facts.findByRole("button", { name: "Correct fact.team_size" }));
    const value = facts.getByLabelText("Value (JSON)") as HTMLTextAreaElement;
    expect(JSON.parse(value.value)).toEqual({ count: 40 });
    await user.clear(value);
    await user.type(value, "55");
    await user.type(facts.getByLabelText("Source URL"), "https://loman.example/about");
    await user.type(facts.getByLabelText("Quote"), "55 people");
    await user.click(facts.getByRole("button", { name: "Save" }));

    expect(await facts.findByText("55")).toBeTruthy();
    const post = fake.entities[":type"][":id"].evidence.$post;
    expect(post.mock.calls[0]?.[0]).toEqual({
      param: { type: "company", id: ID },
      json: {
        kind: "fact.team_size",
        value: 55,
        source: { url: "https://loman.example/about", quote: "55 people" },
      },
    });
    await waitFor(() =>
      expect(facts.queryByLabelText("Value (JSON)")?.textContent).toBeUndefined(),
    );
  });

  test("a correction with no URL and no quote is sent without a source", async () => {
    const fake = leadWithFacts([teamSize()]);
    renderLead(fake);
    const facts = await section();
    const user = userEvent.setup();

    await user.click(await facts.findByRole("button", { name: "Correct fact.team_size" }));
    await user.click(facts.getByRole("button", { name: "Save" }));

    const post = fake.entities[":type"][":id"].evidence.$post;
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(lastJson(post)).toEqual({ kind: "fact.team_size", value: { count: 40 } });
  });

  test("a value that is not JSON, a null and a URL that is not http(s) are refused as typed and nothing is sent", async () => {
    const fake = leadWithFacts([teamSize()]);
    renderLead(fake);
    const facts = await section();
    const user = userEvent.setup();

    await user.click(await facts.findByRole("button", { name: "Correct fact.team_size" }));
    const value = facts.getByLabelText("Value (JSON)");
    await user.clear(value);
    await user.type(value, "forty");
    expect(await facts.findByText("must be valid JSON")).toBeTruthy();
    await user.clear(value);
    await user.type(value, "null");
    expect(await facts.findByText("must not be null")).toBeTruthy();
    await user.clear(value);
    await user.type(value, "40");
    await user.type(facts.getByLabelText("Source URL"), "ftp://loman.example");
    expect(facts.getByLabelText("Source URL").getAttribute("aria-invalid")).toBe("true");

    await user.click(facts.getByRole("button", { name: "Save" }));
    expect(fake.entities[":type"][":id"].evidence.$post).not.toHaveBeenCalled();
  });

  test("a value that is not JSON and a bad URL are both marked at once", async () => {
    renderLead(leadWithFacts([teamSize()]));
    const facts = await section();
    const user = userEvent.setup();

    await user.click(await facts.findByRole("button", { name: "Correct fact.team_size" }));
    const value = facts.getByLabelText("Value (JSON)");
    await user.clear(value);
    await user.type(value, "forty");
    await user.type(facts.getByLabelText("Source URL"), "ftp://loman.example");

    expect(await facts.findByText("must be valid JSON")).toBeTruthy();
    expect(facts.getByLabelText("Source URL").getAttribute("aria-invalid")).toBe("true");
  });

  test("a fact with no current value opens an empty form with no error until Save, which is announced and sends nothing", async () => {
    const fake = leadWithFacts([teamSize({ current: null, flagged: [finding(1)] })]);
    renderLead(fake);
    const facts = await section();
    const user = userEvent.setup();

    await user.click(await facts.findByRole("button", { name: "Correct fact.team_size" }));
    expect((facts.getByLabelText("Value (JSON)") as HTMLTextAreaElement).value).toBe("");
    expect(facts.queryByText("must be valid JSON")?.textContent).toBeUndefined();

    await user.click(facts.getByRole("button", { name: "Save" }));

    expect(await facts.findByText("must be valid JSON")).toBeTruthy();
    expect((await facts.findByRole("alert")).textContent).toContain("Fix the marked fields first.");
    expect(fake.entities[":type"][":id"].evidence.$post).not.toHaveBeenCalled();
  });

  test("an open Correct form follows the finding shown when the fact changes live", async () => {
    const hub = liveHub();
    const fake = leadWithFacts([teamSize()], [teamSize({ current: finding(3, { value: 55 }) })]);
    renderLead(fake, "", { live: hub.value });
    const facts = await section();
    await userEvent
      .setup()
      .click(await facts.findByRole("button", { name: "Correct fact.team_size" }));
    expect(JSON.parse((facts.getByLabelText("Value (JSON)") as HTMLTextAreaElement).value)).toEqual(
      { count: 40 },
    );

    await hub.deliver(LIVE.lead(ID), { asOf: new Date().toISOString(), data: detail() });

    await waitFor(() =>
      expect((facts.getByLabelText("Value (JSON)") as HTMLTextAreaElement).value).toBe("55"),
    );
  });

  test("a fact that combines several findings says what Flag removes and names the finding", async () => {
    const fake = leadWithFacts([
      {
        kind: "fact.leaders",
        combined: true,
        current: finding(4, {
          kind: "wikidata.leaders",
          value: { items: [{ name: "Willy Loman" }] },
        }),
        flagged: [],
      },
    ]);
    renderLead(fake);
    const facts = await section();

    await userEvent
      .setup()
      .click(await facts.findByRole("button", { name: "Flag wikidata.leaders in fact.leaders" }));

    expect(
      facts.getByText("Combines several findings; Flag removes only the one named here."),
    ).toBeTruthy();
    expect(fake.evidence[":id"].flag.$put.mock.calls[0]?.[0]).toEqual({
      param: { id: finding(4).evidenceId },
    });
  });

  test("a correction the API refuses is announced and the form stays open", async () => {
    const fake = leadWithFacts([teamSize()]);
    fake.entities[":type"][":id"].evidence.$post.mockImplementation(async () => reply(500, {}));
    renderLead(fake);
    const facts = await section();
    const user = userEvent.setup();

    await user.click(await facts.findByRole("button", { name: "Correct fact.team_size" }));
    await user.click(facts.getByRole("button", { name: "Save" }));

    expect((await facts.findByRole("alert")).textContent).toContain(
      "Could not save the correction.",
    );
    expect(facts.getByLabelText("Value (JSON)")).toBeTruthy();
  });

  test("a message on the lead's subject reads the facts again", async () => {
    const hub = liveHub();
    const fake = leadWithFacts([teamSize()], [teamSize({ current: finding(3, { value: 55 }) })]);
    renderLead(fake, "", { live: hub.value });
    const facts = await section();
    await facts.findByText("count: 40");

    await hub.deliver(LIVE.lead(ID), { asOf: new Date().toISOString(), data: detail() });

    expect(await facts.findByText("55")).toBeTruthy();
  });
});
