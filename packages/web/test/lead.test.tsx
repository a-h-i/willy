import { describe, expect, mock, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LeadView } from "../src/routes/lead";
import { renderWithClient, reply } from "./helpers";

const ID = "6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8a11";
const AT = "2026-11-20T10:00:00.000Z";

const hosting = {
  type: "hosting",
  step: "http",
  url: "https://loman.example/",
  observedAt: AT,
  strength: "strong",
  evidence: "Server: Vercel",
  value: { provider: "Vercel" },
};

const signalCitation = (overrides: Record<string, unknown> = {}) => ({
  source: "signal",
  key: "hosting:vercel",
  signal: hosting,
  firstSeenAt: AT,
  seen: "current",
  flagged: false,
  ...overrides,
});

const fit = (overrides: Record<string, unknown> = {}) => ({
  serviceSlug: "devops",
  serviceName: "DevOps",
  score: 80,
  adjustedScore: 80,
  citationsHeld: 2,
  citationsTotal: 3,
  rationale: [{ text: "Hosts on Vercel.", citations: [signalCitation()], uncited: false }],
  disqualifiers: [],
  rulesPass: true,
  ranks: true,
  model: "qwen3",
  promptVersion: "1",
  createdAt: AT,
  history: 2,
  ...overrides,
});

const detail = (overrides: Record<string, unknown> = {}) => ({
  company: {
    id: ID,
    domain: "loman.example",
    name: "Loman Logistics",
    firstSeenAt: AT,
    lastSeenAt: AT,
    lastEnrichedAt: AT,
    sources: [],
    signals: [{ step: "http", signals: [hosting] }],
    pages: [],
  },
  status: "ready",
  statusReason: null,
  statusAt: AT,
  userActed: false,
  score: 80,
  breakdown: [{ name: "source", value: 0.5, reason: "YC directory 0.5" }],
  fits: [fit()],
  evaluations: [],
  flagCounts: { hosting: 2 },
  activeFitJobs: [],
  ...overrides,
});

function fakeLead(responses: unknown[]) {
  let call = 0;
  return {
    leads: {
      ":companyId": {
        $get: mock(async () => reply(200, responses[Math.min(call++, responses.length - 1)])),
        flags: { $post: mock(async () => reply(204)) },
        transitions: { $post: mock(async () => reply(201, {})) },
        requalify: { $post: mock(async () => reply(200, { queued: 1, skipped: [] })) },
      },
    },
  };
}

const renderLead = (fake: object) => renderWithClient(<LeadView id={ID} />, fake);

describe("lead", () => {
  test("renders each citation with a source link, evidence and first-seen date", async () => {
    renderLead(fakeLead([detail()]));
    const citation = (await screen.findByText("Vercel")).closest("li") as HTMLElement;

    expect(within(citation).getByText("Server: Vercel").tagName).toBe("CODE");
    expect(
      within(citation)
        .getByRole("link", { name: /source/ })
        .getAttribute("href"),
    ).toBe("https://loman.example/");
    expect(within(citation).getByText(/first seen 2026-11-20/)).toBeTruthy();
    expect(screen.getByText("2 of 3 citations hold")).toBeTruthy();
  });

  test("a page citation shows its excerpt and link", async () => {
    const page = {
      source: "page",
      url: "https://loman.example/security",
      kind: "security",
      excerpt: "We are SOC 2 Type II certified.",
      fetchedAt: AT,
    };
    renderLead(
      fakeLead([
        detail({
          fits: [
            fit({ rationale: [{ text: "Compliance-minded.", citations: [page], uncited: false }] }),
          ],
        }),
      ]),
    );
    const excerpt = await screen.findByText("We are SOC 2 Type II certified.");
    const item = excerpt.closest("li") as HTMLElement;
    expect(
      within(item)
        .getByRole("link", { name: /source/ })
        .getAttribute("href"),
    ).toBe("https://loman.example/security");
  });

  test("a citation to a non-http url renders no link", async () => {
    const bad = signalCitation({ signal: { ...hosting, url: "javascript:alert(1)" } });
    renderLead(
      fakeLead([
        detail({ fits: [fit({ rationale: [{ text: "x", citations: [bad], uncited: false }] })] }),
      ]),
    );
    const citation = (await screen.findByText("Vercel")).closest("li") as HTMLElement;
    expect(within(citation).queryByRole("link")).toBeNull();
  });

  test("the adjusted score and breakdown values show at most two decimals", async () => {
    renderLead(
      fakeLead([
        detail({
          breakdown: [{ name: "fit", value: 33.333333333333336, reason: "devops fit" }],
          fits: [fit({ adjustedScore: 53.333333333333336 })],
        }),
      ]),
    );
    expect(await screen.findByText(/\(adjusted 53\.33\)/)).toBeTruthy();
    expect(screen.getByText("fit").closest("li")?.textContent).toBe("fit 33.33: devops fit");
  });

  test("a fit without citations says so instead of counting zero of zero", async () => {
    renderLead(fakeLead([detail({ fits: [fit({ citationsHeld: 0, citationsTotal: 0 })] })]));
    expect(await screen.findByText("no citations")).toBeTruthy();
    expect(screen.queryByText(/0 of 0/)).toBeNull();
  });

  test("uncited sentence is marked", async () => {
    renderLead(
      fakeLead([
        detail({
          fits: [
            fit({ rationale: [{ text: "Probably growing fast.", citations: [], uncited: true }] }),
          ],
        }),
      ]),
    );
    const sentence = (await screen.findByText("Probably growing fast.")).closest(
      "li",
    ) as HTMLElement;
    expect(within(sentence).getByText("uncited")).toBeTruthy();
  });

  test("an uncited disqualifier is shown as not counted", async () => {
    const disqualifiers = [
      { text: "Agency, not a product company.", citations: [], counts: false },
      { text: "Only hires interns.", citations: [signalCitation()], counts: true },
    ];
    renderLead(fakeLead([detail({ fits: [fit({ disqualifiers, ranks: false })] })]));
    const uncounted = (await screen.findByText("Agency, not a product company.")).closest(
      "li",
    ) as HTMLElement;
    expect(within(uncounted).getByText("not counted")).toBeTruthy();
    const counted = screen.getByText("Only hires interns.").closest("li") as HTMLElement;
    expect(within(counted).queryByText("not counted")).toBeNull();
  });

  test("a fit whose rules no longer pass says so", async () => {
    renderLead(fakeLead([detail({ fits: [fit({ rulesPass: false, ranks: false })] })]));
    expect(await screen.findByText("rules no longer pass")).toBeTruthy();
  });

  test("wrong? flags the signal and refetches the lead", async () => {
    const fake = fakeLead([
      detail(),
      detail({
        fits: [
          fit({
            rationale: [
              {
                text: "Hosts on Vercel.",
                citations: [signalCitation({ flagged: true })],
                uncited: false,
              },
            ],
          }),
        ],
      }),
    ]);
    renderLead(fake);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Flag Hosting Vercel as wrong" }));

    await waitFor(() =>
      expect(fake.leads[":companyId"].flags.$post).toHaveBeenCalledWith({
        param: { companyId: ID },
        json: { signalKey: "hosting:vercel", flagged: true },
      }),
    );
    expect(await screen.findByText("flagged")).toBeTruthy();
    expect(fake.leads[":companyId"].$get).toHaveBeenCalledTimes(2);
  });

  test("a no-longer-seen citation is labelled", async () => {
    renderLead(
      fakeLead([
        detail({
          fits: [
            fit({
              rationale: [
                {
                  text: "Hosts on Vercel.",
                  citations: [signalCitation({ seen: "no_longer_seen" })],
                  uncited: false,
                },
              ],
            }),
          ],
        }),
      ]),
    );
    expect(await screen.findByText("no longer seen")).toBeTruthy();
  });

  test("a missing match shows which steps were checked and when", async () => {
    const evaluations = [
      {
        serviceSlug: "devops",
        serviceName: "DevOps",
        score: 10,
        threshold: 50,
        passed: false,
        disqualified: false,
        matches: [
          {
            ruleId: "r1",
            label: "Runs Kubernetes",
            points: null,
            disqualify: false,
            signals: [],
            checked: [
              { step: "http", at: AT },
              { step: "pages", at: AT },
            ],
          },
        ],
      },
    ];
    renderLead(fakeLead([detail({ evaluations })]));
    expect(await screen.findByText("checked http, pages on 2026-11-20, none found")).toBeTruthy();
  });

  test("a matched fact rule is a positive match, not an absence check", async () => {
    const evaluations = [
      {
        serviceSlug: "devops",
        serviceName: "DevOps",
        score: 10,
        threshold: 5,
        passed: true,
        disqualified: false,
        matches: [
          {
            ruleId: "f1",
            label: "Team over ten",
            points: 10,
            disqualify: false,
            signals: [],
            checked: [],
          },
        ],
      },
    ];
    renderLead(fakeLead([detail({ evaluations })]));
    const item = (await screen.findByText(/Team over ten/)).closest("li") as HTMLElement;
    expect(item.textContent).toContain("10 points");
    expect(item.textContent).not.toContain("none found");
  });

  test("each wrong? button names its signal", async () => {
    renderLead(fakeLead([detail()]));
    expect(
      await screen.findByRole("button", { name: "Flag Hosting Vercel as wrong" }),
    ).toBeTruthy();
  });

  test("do not contact asks for in-page confirmation", async () => {
    const fake = fakeLead([detail()]);
    renderLead(fake);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Do not contact" }));
    expect(fake.leads[":companyId"].transitions.$post).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Confirm do not contact" }));

    await waitFor(() =>
      expect(fake.leads[":companyId"].transitions.$post).toHaveBeenCalledWith({
        param: { companyId: ID },
        json: { to: "do_not_contact" },
      }),
    );
  });

  test("re-qualify queued shows while a fit job is active", async () => {
    renderLead(fakeLead([detail({ activeFitJobs: ["devops"] })]));
    expect(await screen.findByText("re-qualify queued")).toBeTruthy();
  });
});
