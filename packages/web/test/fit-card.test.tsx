import { describe, expect, test } from "bun:test";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LIVE } from "@willy/shared";
import type { Live } from "../src/live/subscriptions";
import { reply } from "./helpers";
import { detail, evidenceOf, fakeLead, ID, renderLead, service, serviceFit } from "./lead-fixtures";

const section = async () => {
  const heading = await screen.findByRole("heading", { level: 2, name: "Fit evaluation" });
  return within(heading.closest("section") as HTMLElement);
};

const withTargets = (fake: ReturnType<typeof fakeLead>) => {
  fake.services.$get.mockImplementation(async () =>
    reply(200, [
      {
        ...service("devops", "DevOps"),
        targetSignals: ["Runs Kubernetes in production", "Hiring platform engineers"],
      },
      { ...service("web", "Web performance"), targetSignals: [] },
    ]),
  );
  return fake;
};

const fakeWith = (...rows: unknown[]) =>
  withTargets(fakeLead([detail()], undefined, undefined, [{ services: rows }]));

const cited = evidenceOf(1, {
  kind: "job_post",
  url: "https://loman.example/jobs/platform",
  quote: "We are hiring two platform engineers.",
});
const flagged = evidenceOf(2, { kind: "news", url: "https://news.example/loman", flagged: true });

const devops = serviceFit({
  detail: {
    ...serviceFit().detail,
    hits: [
      { nodeId: "n1", label: "Team of 20 to 200", effect: { kind: "points", points: 20 } },
      { nodeId: "n2", label: "Agency", effect: { kind: "disqualify" } },
    ],
    fit: {
      service: "devops",
      url: "https://loman.example",
      rationale: [
        { text: "They are scaling the platform team.", citations: ["ref1"] },
        { text: "No mention of cloud cost.", citations: [] },
      ],
      disqualifiers: [],
      ratings: {
        t1: { evidence: "strong", citations: ["ref1"] },
        t2: { evidence: "weak", citations: [] },
      },
    },
    citations: [{ ref: "ref1", evidenceId: cited.id }],
  },
  evidence: [cited],
});

const web = serviceFit({
  service: { slug: "web", name: "Web performance" },
  score: 10,
  disqualified: true,
  detail: {
    ...serviceFit().detail,
    hits: [{ nodeId: "n2", label: "Agency", effect: { kind: "disqualify" } }],
    fit: null,
    citations: [],
  },
});

const FIT_PIPELINE = "f0000000-0000-4000-8000-000000000001";
const listed = (...seeds: (string | undefined)[]) =>
  seeds.map((seed, i) => ({
    id: i === 0 ? FIT_PIPELINE : crypto.randomUUID(),
    name: `Pipeline ${i}`,
    version: 1,
    updatedAt: "2026-12-02T10:00:00.000Z",
    runs: { active: 0, waiting: 0 },
    ...(seed && { seed }),
  }));

describe("Refit", () => {
  test("runs the seeded fit pipeline on this company", async () => {
    const fake = fakeWith(devops);
    fake.pipelines.$get.mockImplementation(async () => reply(200, listed("fit", "enrich")));
    renderLead(fake);
    const fit = await section();

    await userEvent.setup().click(await fit.findByRole("button", { name: "Refit" }));

    await waitFor(() => expect(fake.pipelines[":id"].runs.$post).toHaveBeenCalledTimes(1));
    expect(fake.pipelines[":id"].runs.$post.mock.calls[0]?.[0]).toEqual({
      param: { id: FIT_PIPELINE },
      json: { entity: { type: "company", id: ID } },
    });
    expect(await fit.findByText("Refit started")).toBeTruthy();
  });

  test("says already running when the fit pipeline has an active run on the company", async () => {
    const fake = fakeWith(devops);
    fake.pipelines.$get.mockImplementation(async () => reply(200, listed("fit")));
    fake.pipelines[":id"].runs.$post.mockImplementation(async () =>
      reply(409, { error: "active_run" }),
    );
    renderLead(fake);
    const fit = await section();

    await userEvent.setup().click(await fit.findByRole("button", { name: "Refit" }));

    expect(await fit.findByText("Already running")).toBeTruthy();
  });

  test("is not offered when no pipeline came from the fit seed", async () => {
    const fake = fakeWith(devops);
    fake.pipelines.$get.mockImplementation(async () => reply(200, listed(undefined, "enrich")));
    renderLead(fake);
    const fit = await section();
    await fit.findByRole("tab", { name: "DevOps" });
    expect(fit.queryByRole("button", { name: "Refit" })?.textContent).toBeUndefined();
  });
});

describe("fit card", () => {
  test("a tab per service, the first one open", async () => {
    renderLead(fakeWith(devops, web));
    const fit = await section();
    const tabs = await fit.findAllByRole("tab");
    expect(tabs.map((t) => t.textContent)).toEqual(["DevOps", "Web performance"]);
    expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
    expect(fit.getByText("72")).toBeTruthy();
    await userEvent.click(tabs[1] as HTMLElement);
    expect(await fit.findByText("10")).toBeTruthy();
  });

  test("the score, the rating of each target signal, the rationale and the rule hits", async () => {
    renderLead(fakeWith(devops));
    const fit = await section();
    expect(await fit.findByText("Runs Kubernetes in production")).toBeTruthy();
    const ratings = fit.getByRole("list", { name: "Ratings" });
    const items = within(ratings).getAllByRole("listitem");
    expect(items[0]?.textContent).toContain("Runs Kubernetes in production");
    expect(items[0]?.textContent).toContain("strong");
    expect(items[1]?.textContent).toContain("Hiring platform engineers");
    expect(items[1]?.textContent).toContain("weak");
    const rationale = within(fit.getByRole("list", { name: "Rationale" })).getAllByRole("listitem");
    expect(rationale.map((i) => i.textContent)).toEqual([
      expect.stringContaining("They are scaling the platform team."),
      expect.stringContaining("No mention of cloud cost."),
    ]);
    const hits = within(fit.getByRole("list", { name: "Rules" })).getAllByRole("listitem");
    expect(hits.map((h) => h.textContent)).toEqual([
      "Team of 20 to 200+20 points",
      "Agencydisqualifies",
    ]);
  });

  test("ratings are labelled with the target signals the row was judged on, not the service's current ones", async () => {
    const judged = serviceFit({
      detail: {
        ...devops.detail,
        service: { targetSignals: ["Uses Terraform", "Runs on AWS"], disqualifiers: [] },
      },
      evidence: [cited],
    });
    renderLead(fakeWith(judged));
    const fit = await section();
    const ratings = await fit.findByRole("list", { name: "Ratings" });
    const items = within(ratings).getAllByRole("listitem");
    expect(items[0]?.textContent).toContain("Uses Terraform");
    expect(items[0]?.textContent).toContain("strong");
    expect(items[1]?.textContent).toContain("Runs on AWS");
    expect(fit.queryByText("Runs Kubernetes in production")).toBeNull();
  });

  test("when and by which pipeline name and version", async () => {
    renderLead(fakeWith(devops));
    const fit = await section();
    expect(await fit.findByText(/Fit and readiness v3/)).toBeTruthy();
    expect(fit.getByText(/1 Dec/)).toBeTruthy();
  });

  test("a disqualified row says so with the rule that did it, or the fit's disqualifier", async () => {
    const byFit = serviceFit({
      disqualified: true,
      detail: {
        ...serviceFit().detail,
        fit: {
          service: "devops",
          url: "https://loman.example",
          rationale: [],
          disqualifiers: [{ text: "They run no software of their own.", citations: [] }],
          ratings: {},
        },
      },
    });
    renderLead(fakeWith(web, byFit));
    const fit = await section();
    expect(await fit.findByText("Disqualified: Agency")).toBeTruthy();
    await userEvent.click(fit.getByRole("tab", { name: "DevOps" }));
    expect(await fit.findByText("Disqualified: They run no software of their own.")).toBeTruthy();
  });

  test("a citation is a chip of the finding's kind linking to its source, with the quote on focus", async () => {
    renderLead(fakeWith(devops));
    const fit = await section();
    const chips = await fit.findAllByRole("link", { name: "job_post, loman.example" });
    expect(chips.length).toBeGreaterThan(0);
    const chip = chips[0] as HTMLElement;
    expect(chip.getAttribute("href")).toBe("https://loman.example/jobs/platform");
    expect(chip.getAttribute("target")).toBe("_blank");
    await userEvent.tab();
    await act(async () => chip.focus());
    expect((await screen.findByRole("tooltip")).textContent).toBe(
      "We are hiring two platform engineers.",
    );
  });

  test("a flagged citation is named flagged", async () => {
    const row = serviceFit({
      detail: {
        ...devops.detail,
        fit: {
          ...devops.detail.fit,
          rationale: [{ text: "Press coverage.", citations: ["ref2"] }],
          ratings: {},
        },
        citations: [{ ref: "ref2", evidenceId: flagged.id }],
      },
      evidence: [flagged],
    });
    renderLead(fakeWith(row));
    const fit = await section();
    expect(await fit.findByRole("link", { name: "news, news.example, flagged" })).toBeTruthy();
  });

  test("a citation whose source is not a web page shows its quote on focus without a link", async () => {
    const note = evidenceOf(3, { kind: "note", url: "call:2026-05-01", quote: "Said on a call." });
    const row = serviceFit({
      detail: {
        ...devops.detail,
        fit: {
          ...devops.detail.fit,
          rationale: [{ text: "From a call.", citations: ["ref3"] }],
          ratings: {},
        },
        citations: [{ ref: "ref3", evidenceId: note.id }],
      },
      evidence: [note],
    });
    renderLead(fakeWith(row));
    const fit = await section();
    const chip = await fit.findByText("note");
    expect(fit.queryAllByRole("link")).toEqual([]);
    await act(async () => chip.focus());
    expect((await screen.findByRole("tooltip")).textContent).toBe("Said on a call.");
  });

  test("a claim with no citation shows no chip, a ref the lead has no finding for shows none", async () => {
    const row = serviceFit({
      detail: {
        ...devops.detail,
        fit: {
          ...devops.detail.fit,
          rationale: [{ text: "Unsourced claim.", citations: ["gone"] }],
          ratings: {},
        },
        citations: [{ ref: "gone", evidenceId: null }],
      },
      evidence: [],
    });
    renderLead(fakeWith(row));
    const fit = await section();
    await fit.findByText("Unsourced claim.");
    expect(fit.queryAllByRole("link")).toEqual([]);
  });

  test("a card citing a flagged finding says so", async () => {
    const row = serviceFit({
      detail: {
        ...devops.detail,
        citations: [
          { ref: "ref1", evidenceId: cited.id },
          { ref: "ref2", evidenceId: flagged.id },
        ],
      },
      evidence: [cited, flagged],
    });
    renderLead(fakeWith(row));
    const fit = await section();
    expect(await fit.findByText("cites a flagged finding")).toBeTruthy();
  });

  test("no flagged finding, no mark", async () => {
    renderLead(fakeWith(devops));
    const fit = await section();
    await fit.findByRole("tab", { name: "DevOps" });
    expect(fit.queryByText("cites a flagged finding")).toBeNull();
  });

  test("a lead with no readiness says there is no fit yet", async () => {
    renderLead(fakeWith());
    const fit = await section();
    expect(await fit.findByText("No fit yet")).toBeTruthy();
    expect(fit.queryByRole("tab")).toBeNull();
  });

  test("a failed read says so", async () => {
    const fake = fakeWith(devops);
    fake.leads[":companyId"].readiness.$get.mockImplementation(async () => reply(500, {}));
    renderLead(fake);
    const fit = await section();
    expect(await fit.findByText("Could not load the fit evaluation.")).toBeTruthy();
  });

  test("a refresh of the lead lists reads the fit again", async () => {
    const handlers = new Map<string, (data: Uint8Array) => void>();
    const live: Live = {
      state: "live",
      subscribe: (subject, handler) => {
        handlers.set(subject, handler);
        return () => handlers.delete(subject);
      },
    };
    const fake = withTargets(
      fakeLead([detail()], undefined, undefined, [
        { services: [serviceFit({ score: 40 })] },
        { services: [serviceFit({ score: 88 })] },
      ]),
    );
    renderLead(fake, "", { live });
    const fit = await section();
    await fit.findByText("40");
    await act(async () => {
      handlers.get(LIVE.leads)?.(
        new TextEncoder().encode(JSON.stringify({ asOf: new Date().toISOString(), data: null })),
      );
    });
    expect(await fit.findByText("88")).toBeTruthy();
    cleanup();
  });

  test("a message on the lead's subject reads the fit again", async () => {
    const handlers = new Map<string, (data: Uint8Array) => void>();
    const live: Live = {
      state: "live",
      subscribe: (subject, handler) => {
        handlers.set(subject, handler);
        return () => handlers.delete(subject);
      },
    };
    const fake = withTargets(
      fakeLead([detail()], undefined, undefined, [
        { services: [serviceFit({ score: 40 })] },
        { services: [serviceFit({ score: 88 })] },
      ]),
    );
    renderLead(fake, "", { live });
    const fit = await section();
    await fit.findByText("40");
    await act(async () => {
      handlers.get(LIVE.lead(ID))?.(
        new TextEncoder().encode(JSON.stringify({ asOf: new Date().toISOString(), data: null })),
      );
    });
    expect(await fit.findByText("88")).toBeTruthy();
    expect(fake.leads[":companyId"].readiness.$get).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(fit.queryByText("40")?.textContent).toBeUndefined());
    cleanup();
  });
});
