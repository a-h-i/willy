import { describe, expect, mock, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Service } from "@willy/shared";
import { checkExpression } from "@willy/shared/cel";
import { RulesEditor } from "../src/routes/rules-editor";
import { renderWithClient, reply } from "./helpers";

const COMPANY_ID = "6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8a11";

const service = (overrides: Partial<Service> = {}): Service => ({
  slug: "web-design",
  name: "Web design",
  pitch: "",
  priceNotes: "",
  targetSignals: [],
  disqualifiers: [],
  priorityWeight: 0.5,
  active: true,
  rules: [],
  llmThreshold: 25,
  ...overrides,
});

const smallTeam = {
  id: "small-team",
  kind: "fact" as const,
  label: "Small team",
  expr: "company.teamSize <= 50",
  effect: { points: 10 },
};
const oldSite = {
  id: "old-site",
  kind: "signal" as const,
  label: "Old site",
  filter: 's.strength == "strong"',
  test: { op: "exists" as const },
  effect: { points: 20 },
};

function fakeClient(overrides: Record<string, unknown> = {}) {
  return {
    companies: {
      $get: mock(async () =>
        reply(200, {
          items: [
            {
              id: COMPANY_ID,
              domain: "loman.example",
              name: "Loman & Sons",
              sources: [],
              signalCount: 0,
              lastEnrichedAt: null,
            },
          ],
          nextCursor: null,
        }),
      ),
    },
    services: {
      ":slug": {
        $put: mock(async () => reply(200, {})),
        rules: {
          preview: {
            $post: mock(async () =>
              reply(200, {
                serviceSlug: "web-design",
                serviceName: "Web design",
                score: 30,
                threshold: 25,
                passed: true,
                disqualified: false,
                matches: [
                  {
                    ruleId: "small-team",
                    label: "Small team",
                    points: 10,
                    disqualify: false,
                    signals: [],
                    checked: [],
                  },
                ],
              }),
            ),
          },
        },
        requalify: {
          $post: mock(async () => reply(200, { queued: 0, skipped: [] })),
        },
      },
    },
    ...overrides,
  };
}

const render = (svc: Service, fake = fakeClient()) => {
  renderWithClient(<RulesEditor service={svc} onClose={() => {}} />, fake);
  return fake;
};

describe("rules editor", () => {
  test("an invalid expression shows the checker message before saving and blocks save", async () => {
    const fake = render(service());
    const user = userEvent.setup();
    const expr = "company.nope > 1";
    const expected = checkExpression("fact", expr);
    if (expected.ok) throw new Error("fixture expression must be invalid");

    await user.click(screen.getByRole("button", { name: "Add rule" }));
    const rule = within(screen.getByRole("group", { name: "Rule 1" }));
    await user.type(rule.getByLabelText("Label"), "Nope");
    await user.type(rule.getByLabelText("Expression"), expr);

    expect(
      await rule.findByText(
        (_, el) => el?.className === "field-error" && el.textContent === expected.message,
      ),
    ).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(fake.services[":slug"].$put).not.toHaveBeenCalled();
  });

  test("a missing rule cannot be saved without a step", async () => {
    const fake = render(service());
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Add rule" }));
    const rule = within(screen.getByRole("group", { name: "Rule 1" }));
    await user.selectOptions(rule.getByLabelText("Kind"), "signal");
    await user.type(rule.getByLabelText("Label"), "No security page");
    await user.type(rule.getByLabelText("Expression"), 's.strength == "strong"');
    await user.selectOptions(rule.getByLabelText("Test"), "missing");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(await rule.findByText(/steps/i, { selector: ".field-error" })).toBeTruthy();
    expect(fake.services[":slug"].$put).not.toHaveBeenCalled();

    await user.selectOptions(rule.getByLabelText("Steps"), ["pages"]);
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fake.services[":slug"].$put).toHaveBeenCalledTimes(1));
  });

  test("a valid rule saves with the service", async () => {
    const fake = render(service());
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Add rule" }));
    const rule = within(screen.getByRole("group", { name: "Rule 1" }));
    await user.type(rule.getByLabelText("Label"), "Small team");
    await user.type(rule.getByLabelText("Expression"), "company.teamSize <= 50");
    await user.clear(screen.getByLabelText("LLM threshold"));
    await user.type(screen.getByLabelText("LLM threshold"), "30");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fake.services[":slug"].$put).toHaveBeenCalledTimes(1));
    expect(fake.services[":slug"].$put).toHaveBeenCalledWith({
      param: { slug: "web-design" },
      json: {
        ...service(),
        llmThreshold: 30,
        rules: [
          {
            id: expect.stringMatching(/^[a-z0-9-]{1,40}$/),
            kind: "fact",
            label: "Small team",
            expr: "company.teamSize <= 50",
            effect: { points: 10 },
          },
        ],
      },
    });
  });

  test("both example rules pass the checker", async () => {
    render(service());
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Insert example signal rule" }));
    await user.click(screen.getByRole("button", { name: "Insert example fact rule" }));

    expect(screen.getByRole("group", { name: "Rule 2" })).toBeTruthy();
    expect(document.querySelectorAll(".field-error").length).toBe(0);
  });

  test("preview shows matches and score for the chosen company", async () => {
    const fake = render(service({ rules: [smallTeam] }));
    const user = userEvent.setup();

    await user.selectOptions(await screen.findByLabelText("Company"), COMPANY_ID);
    await user.click(screen.getByRole("button", { name: "Test against company" }));

    expect(await screen.findByText(/Score 30 of 25/)).toBeTruthy();
    expect(screen.getByText(/Small team/, { selector: ".preview li" })).toBeTruthy();
    expect(fake.services[":slug"].rules.preview.$post).toHaveBeenCalledWith({
      param: { slug: "web-design" },
      json: { rules: [smallTeam], llmThreshold: 25, companyId: COMPANY_ID },
    });
  });

  test("the API's invalid_rule issue appears on the matching rule", async () => {
    const fake = fakeClient();
    fake.services[":slug"].$put = mock(async () =>
      reply(400, {
        error: "invalid_rule",
        issues: [{ path: ["rules", 1, "filter"], message: "Server rejects this filter" }],
      }),
    );
    render(service({ rules: [smallTeam, oldSite] }), fake);
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Save" }));

    const second = within(await screen.findByRole("group", { name: "Rule 2" }));
    expect(await second.findByText("Server rejects this filter")).toBeTruthy();
    const first = within(screen.getByRole("group", { name: "Rule 1" }));
    expect(first.queryByText("Server rejects this filter")).toBeNull();
  });

  test("re-qualify affected leads shows the queued count", async () => {
    const fake = fakeClient();
    fake.services[":slug"].requalify.$post = mock(async () =>
      reply(200, {
        queued: 3,
        skipped: [
          { reason: "running", count: 2 },
          { reason: "no_model", count: 1 },
        ],
      }),
    );
    render(service(), fake);
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Re-qualify affected leads" }));

    expect(
      await screen.findByText(
        "3 queued; 2 already being qualified; 1 skipped — no worker has the model",
      ),
    ).toBeTruthy();
    expect(fake.services[":slug"].requalify.$post).toHaveBeenCalledWith({
      param: { slug: "web-design" },
    });
  });

  test("re-qualify is disabled while the rules have unsaved changes", async () => {
    const fake = render(service({ rules: [smallTeam] }));
    const user = userEvent.setup();
    const button = screen.getByRole("button", { name: "Re-qualify affected leads" });
    expect((button as HTMLButtonElement).disabled).toBe(false);

    await user.type(
      within(screen.getByRole("group", { name: "Rule 1" })).getByLabelText("Label"),
      "!",
    );

    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Save the rules first")).toBeTruthy();
    expect(fake.services[":slug"].requalify.$post).not.toHaveBeenCalled();
  });

  test("the help explains missing facts and has()", () => {
    render(service());

    expect(screen.getAllByText(/!has\(company\.teamSize\)/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/negated comparison on a missing fact can match/)).toBeNull();
  });

  test("re-qualify is enabled after a save even when the API returns reordered rules", async () => {
    const fake = fakeClient();
    fake.services[":slug"].$put = mock(async () =>
      reply(200, {
        ...service(),
        rules: [
          {
            effect: { points: 10 },
            expr: "company.teamSize <= 50",
            label: "Small team!",
            kind: "fact",
            id: "small-team",
          },
        ],
      }),
    );
    render(service({ rules: [smallTeam] }), fake);
    const user = userEvent.setup();

    await user.type(
      within(screen.getByRole("group", { name: "Rule 1" })).getByLabelText("Label"),
      "!",
    );
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Saved");

    const button = screen.getByRole("button", { name: "Re-qualify affected leads" });
    expect((button as HTMLButtonElement).disabled).toBe(false);
  });
});
