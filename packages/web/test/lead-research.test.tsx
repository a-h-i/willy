import { describe, expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import { AT, detail, fakeLead, renderLead } from "./lead-fixtures";

const DAY = 86_400_000;
const soon = (days: number) => new Date(Date.now() + days * DAY - 60_000).toISOString();

const done = (overrides: Record<string, unknown> = {}) => ({
  state: "done",
  provider: "deepseek",
  model: "deepseek-flash",
  researchedAt: AT,
  expiresAt: soon(30),
  brief: "Acme builds <b>robots</b> and raised a seed round.",
  sources: [
    { n: 1, url: "https://acme.io/a", title: "Acme <i>home</i>", citedText: "Acme builds robots." },
    { n: 2, url: "javascript:alert(1)", title: "Bad link", citedText: "x" },
  ],
  traits: [
    { trait: "usesLlmApis", answer: "yes", reason: "Calls OpenAI in its docs.", sources: [1] },
  ],
  traitsMissing: false,
  ...overrides,
});

const panel = async () => within(await screen.findByRole("region", { name: "Research" }));

describe("the Research panel", () => {
  test("the panel shows the brief, numbered source links, model, date and expiry", async () => {
    renderLead(fakeLead([detail({ research: done() })]));
    const p = await panel();

    expect(p.getByText(/deepseek-flash/)).toBeTruthy();
    expect(p.getByText(/expires in 30 days/)).toBeTruthy();
    const link = p.getAllByRole("link", { name: "w1" })[0] as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe("https://acme.io/a");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer nofollow");
    expect(p.getByText("Acme builds <b>robots</b> and raised a seed round.")).toBeTruthy();
    expect(p.getByText("Acme <i>home</i>")).toBeTruthy();
  });

  test("a source that is not http(s) is not a link", async () => {
    renderLead(fakeLead([detail({ research: done() })]));
    const p = await panel();
    expect(p.queryByRole("link", { name: "w2" })).toBeNull();
    expect(p.getByText("Bad link")).toBeTruthy();
  });

  test("trait rows show value, reason and sources", async () => {
    renderLead(fakeLead([detail({ research: done() })]));
    const p = await panel();
    const row = p.getByText("Uses LLM APIs").closest("li") as HTMLElement;
    expect(within(row).getByText("yes")).toBeTruthy();
    expect(within(row).getByText("Calls OpenAI in its docs.")).toBeTruthy();
    expect(within(row).getByRole("link", { name: "w1" }).getAttribute("href")).toBe(
      "https://acme.io/a",
    );
  });

  test("each unresearched state reads as the spec says", async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ state: "skipped", reason: "disqualified" }, "Not researched: every service disqualified"],
      [{ state: "failed", reason: "empty brief" }, "Research failed: empty brief"],
      [{ state: "waiting" }, "Research waiting for a worker"],
      [{ state: "skipped", reason: "no_worker" }, "Research waiting for a worker"],
    ];
    for (const [research, text] of cases) {
      renderLead(fakeLead([detail({ research })]));
      const p = await panel();
      expect(p.getByText(text)).toBeTruthy();
      expect(p.queryByText("deepseek-flash")).toBeNull();
      screen.getByText(text).ownerDocument.body.innerHTML = "";
    }
  });

  test("research off shows no panel", async () => {
    renderLead(fakeLead([detail({ research: { state: "none" } })]));
    await screen.findByRole("region", { name: "Fit evaluation" });
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "Research" })?.textContent).toBeUndefined(),
    );
  });
});
