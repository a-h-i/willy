import { describe, expect, mock, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ServiceView } from "@willy/shared";
import { checkExpression } from "@willy/shared/cel";
import { useState } from "react";
import { type RulesDraft, toRulesDraft } from "../src/offer/services/rule-fields";
import { RulesEditor } from "../src/offer/services/rules-editor";
import { renderWithClient, reply } from "./helpers";

const COMPANY_ID = "6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8a11";

const service = (overrides: Partial<ServiceView> = {}): ServiceView => ({
  slug: "web-design",
  name: "Web design",
  pitch: "",
  priceNotes: "",
  targetSignals: [],
  disqualifiers: [],
  priorityWeight: 0.5,
  active: false,
  activatedAt: null,
  rules: [],
  llmThreshold: 25,
  updatedAt: "2026-12-01T09:30:00.000Z",
  updatedBy: null,
  updatedVia: null,
  profiles: [],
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

const anchorView = (key: string, archivedAt: string | null = null) => ({
  id: crypto.randomUUID(),
  key,
  label: key,
  description: `${key} companies`,
  archivedAt,
  companies: 0,
});

function fakeClient(overrides: Record<string, unknown> = {}) {
  return {
    industries: {
      $get: mock(async () =>
        reply(200, [
          anchorView("health-and-care"),
          anchorView("mining", "2026-12-01T00:00:00.000Z"),
        ]),
      ),
    },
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
        $patch: mock(async () => reply(200, {})),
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

function Harness({
  service: svc,
  editing,
  onDelete,
  onToggleActive = () => {},
}: {
  service: ServiceView;
  editing: boolean;
  onDelete: () => void;
  onToggleActive?: (active: boolean) => void;
}) {
  const [draft, setDraft] = useState<RulesDraft | null>(editing ? toRulesDraft(svc) : null);
  return (
    <RulesEditor
      service={svc}
      draft={draft}
      setDraft={setDraft}
      onDelete={onDelete}
      onToggleActive={onToggleActive}
    />
  );
}

const render = (
  svc: ServiceView,
  fake = fakeClient(),
  editing = true,
  onDelete = () => {},
  onToggleActive = (_active: boolean) => {},
) => {
  renderWithClient(
    <Harness service={svc} editing={editing} onDelete={onDelete} onToggleActive={onToggleActive} />,
    fake,
  );
  return fake;
};

const openTestTool = (user: ReturnType<typeof userEvent.setup>) =>
  user.click(screen.getByRole("button", { name: "Test the rules against a company" }));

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
      await rule.findByText((_, el) => el?.tagName === "P" && el.textContent === expected.message),
    ).toBeTruthy();
    expect(rule.getByLabelText("Expression").getAttribute("aria-invalid")).toBe("true");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(fake.services[":slug"].$patch).not.toHaveBeenCalled();
  });

  test("the rule editor shows an unknown key's error before saving", async () => {
    const fake = render(service());
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Add rule" }));
    const rule = within(screen.getByRole("group", { name: "Rule 1" }));
    await user.type(rule.getByLabelText("Label"), "Mines");
    await user.type(rule.getByLabelText("Expression"), '"mining" in company.industries');

    expect(
      await rule.findByText(
        (_, el) => el?.tagName === "P" && el.textContent === 'unknown industry "mining"',
      ),
    ).toBeTruthy();
    expect(rule.getByLabelText("Expression").getAttribute("aria-invalid")).toBe("true");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(fake.services[":slug"].$patch).not.toHaveBeenCalled();

    await user.clear(rule.getByLabelText("Expression"));
    await user.type(rule.getByLabelText("Expression"), '"health-and-care" in company.industries');
    await waitFor(() =>
      expect(rule.getByLabelText("Expression").getAttribute("aria-invalid")).not.toBe("true"),
    );
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fake.services[":slug"].$patch).toHaveBeenCalledTimes(1));
  });

  test("a missing rule over tenders shows its error under the steps before saving", async () => {
    const fake = render(service());
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Add rule" }));
    const rule = within(screen.getByRole("group", { name: "Rule 1" }));
    await user.selectOptions(rule.getByLabelText("Kind"), "signal");
    await user.type(rule.getByLabelText("Label"), "No tender");
    await user.type(rule.getByLabelText("Expression"), 's.type == "tender"');
    await user.selectOptions(rule.getByLabelText("Test"), "missing");
    await user.selectOptions(rule.getByLabelText("Steps"), ["tenders"]);

    expect(
      await rule.findByText("tenders are never checked for a company without one; use exists"),
    ).toBeTruthy();
    expect(rule.getByLabelText("Steps").getAttribute("aria-invalid")).toBe("true");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(fake.services[":slug"].$patch).not.toHaveBeenCalled();
  });

  test("the help offers the live industry keys", async () => {
    render(service());
    await userEvent.setup().click(screen.getByRole("button", { name: "How rules work" }));

    expect(await screen.findByText("health-and-care")).toBeTruthy();
    expect(screen.queryByText("mining")).toBeNull();
  });

  test("the help says matches() takes a regex without (?i)", async () => {
    render(service());
    await userEvent.setup().click(screen.getByRole("button", { name: "How rules work" }));

    expect(
      await screen.findByText(
        (_, el) =>
          el?.tagName === "P" &&
          el.textContent ===
            "matches() takes a regular expression. Inline flags such as (?i) are not supported: lower-case the text with lowerAscii() and write the pattern in lower case.",
      ),
    ).toBeTruthy();
  });

  test("the rule editor refuses (?i) before saving", async () => {
    const fake = render(service());
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Add rule" }));
    const rule = within(screen.getByRole("group", { name: "Rule 1" }));
    await user.selectOptions(rule.getByLabelText("Kind"), "signal");
    await user.type(rule.getByLabelText("Label"), "Devops");
    await user.type(rule.getByLabelText("Expression"), 's.value.title.matches("(?i)devops")');

    expect(
      await rule.findByText(
        (_, el) => el?.tagName === "P" && !!el.textContent?.includes("lowerAscii()"),
      ),
    ).toBeTruthy();
    expect(rule.getByLabelText("Expression").getAttribute("aria-invalid")).toBe("true");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(fake.services[":slug"].$patch).not.toHaveBeenCalled();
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

    await waitFor(() =>
      expect(rule.getByLabelText("Steps").getAttribute("aria-invalid")).toBe("true"),
    );
    expect(document.activeElement).toBe(rule.getByLabelText("Steps"));
    expect(fake.services[":slug"].$patch).not.toHaveBeenCalled();

    await user.selectOptions(rule.getByLabelText("Steps"), ["pages"]);
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fake.services[":slug"].$patch).toHaveBeenCalledTimes(1));
  });

  test("a valid rule saves with the service and the updatedAt it loaded as basedOn", async () => {
    const fake = render(service());
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Add rule" }));
    const rule = within(screen.getByRole("group", { name: "Rule 1" }));
    await user.type(rule.getByLabelText("Label"), "Small team");
    await user.type(rule.getByLabelText("Expression"), "company.teamSize <= 50");
    await user.clear(screen.getByLabelText("LLM threshold"));
    await user.type(screen.getByLabelText("LLM threshold"), "30");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fake.services[":slug"].$patch).toHaveBeenCalledTimes(1));
    expect(fake.services[":slug"].$patch).toHaveBeenCalledWith({
      param: { slug: "web-design" },
      json: {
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
        basedOn: "2026-12-01T09:30:00.000Z",
      },
    });
  });

  test("a rank effect is set with a number, checked live and saved", async () => {
    const fake = render(service({ rules: [smallTeam] }));
    const user = userEvent.setup();

    const rule = within(screen.getByRole("group", { name: "Rule 1" }));
    await user.selectOptions(rule.getByLabelText("Effect"), "rank");
    const factor = rule.getByLabelText("Rank ×");
    expect((factor as HTMLInputElement).value).toBe("0.8");
    expect(factor.getAttribute("step")).toBe("0.05");

    await user.clear(factor);
    await user.type(factor, "1.2");
    await waitFor(() =>
      expect(rule.queryByText("Use a number above 0 and below 1")?.textContent).toBeDefined(),
    );

    await user.clear(factor);
    await user.type(factor, "0.6");
    await waitFor(() =>
      expect(rule.queryByText("Use a number above 0 and below 1")?.textContent).toBeUndefined(),
    );
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fake.services[":slug"].$patch).toHaveBeenCalledTimes(1));
    expect(fake.services[":slug"].$patch).toHaveBeenCalledWith(
      expect.objectContaining({
        json: expect.objectContaining({
          rules: [{ ...smallTeam, effect: { rank: 0.6 } }],
        }),
      }),
    );
  });

  test("the preview shows a matching rank rule as its factor", async () => {
    const fake = fakeClient();
    fake.services[":slug"].rules.preview.$post = mock(async () =>
      reply(200, {
        score: 10,
        threshold: 25,
        passed: false,
        disqualified: false,
        matches: [
          {
            ruleId: "slow",
            label: "Slow buyer",
            points: null,
            disqualify: false,
            rank: 0.8,
            signals: [],
            checked: [],
          },
        ],
        misses: [],
      }),
    );
    render(service({ rules: [smallTeam] }), fake);
    const user = userEvent.setup();
    await openTestTool(user);
    await user.selectOptions(await screen.findByLabelText("Company"), COMPANY_ID);
    await user.click(screen.getByRole("button", { name: "Test against company" }));
    expect(await screen.findByText(/Slow buyer rank ×0.8/)).toBeTruthy();
  });

  test("the view shows a rank effect with its factor", () => {
    render(service({ rules: [{ ...smallTeam, effect: { rank: 0.8 } }] }), fakeClient(), false);
    expect(screen.getByText("Lower rank ×")).toBeTruthy();
    expect(screen.getByText("0.8")).toBeTruthy();
  });

  test("a changed_since reply on the rules offers Reload, which keeps the typed threshold and focuses the form", async () => {
    const fresh = service({
      rules: [smallTeam],
      updatedAt: "2026-12-02T08:00:00.000Z",
      updatedBy: { id: "b1ff", name: "Biff Loman" },
      updatedVia: "claude-desktop",
    });
    const base = fakeClient();
    const fake = {
      ...base,
      services: {
        $get: mock(async () => reply(200, [fresh])),
        ":slug": {
          ...base.services[":slug"],
          $patch: mock(async () =>
            reply(409, {
              error: "changed_since",
              by: { id: "b1ff", name: "Biff Loman" },
              at: fresh.updatedAt,
              via: "claude-desktop",
            }),
          ),
        },
      },
    };
    render(service(), fake);
    const user = userEvent.setup();

    await user.clear(screen.getByLabelText("LLM threshold"));
    await user.type(screen.getByLabelText("LLM threshold"), "40");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(
      await screen.findByText(/^Changed by Biff Loman at .+ via claude-desktop$/),
    ).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Reload" }));

    await waitFor(() => expect(screen.getByRole("group", { name: "Rule 1" })).toBeTruthy());
    expect((screen.getByLabelText("LLM threshold") as HTMLInputElement).value).toBe("40");
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByLabelText("LLM threshold"));
  });

  test("both example rules pass the checker", async () => {
    render(service());
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Insert example signal rule" }));
    await user.click(screen.getByRole("button", { name: "Insert example fact rule" }));

    expect(screen.getByRole("group", { name: "Rule 2" })).toBeTruthy();
    expect(document.querySelector('[aria-invalid="true"]')).toBeNull();
  });

  test("preview shows matches and score for the chosen company", async () => {
    const fake = render(service({ rules: [smallTeam] }));
    const user = userEvent.setup();

    await openTestTool(user);
    await user.selectOptions(await screen.findByLabelText("Company"), COMPANY_ID);
    await user.click(screen.getByRole("button", { name: "Test against company" }));

    expect(await screen.findByText(/Score 30 of 25/)).toBeTruthy();
    expect(screen.getByText(/Small team \+10/)).toBeTruthy();
    expect(fake.services[":slug"].rules.preview.$post).toHaveBeenCalledWith({
      param: { slug: "web-design" },
      json: { rules: [smallTeam], llmThreshold: 25, companyId: COMPANY_ID },
    });
  });

  test("the API's invalid_rule issue appears on the matching rule", async () => {
    const fake = fakeClient();
    fake.services[":slug"].$patch = mock(async () =>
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
    expect(second.getByLabelText("Expression").getAttribute("aria-invalid")).toBe("true");
    const first = within(screen.getByRole("group", { name: "Rule 1" }));
    expect(first.queryByText("Server rejects this filter")).toBeNull();
  });

  test("re-qualify affected leads shows the queued count", async () => {
    const fake = fakeClient();
    fake.services[":slug"].requalify.$post = mock(async () =>
      reply(200, {
        queued: 3,
        skipped: [{ reason: "running", count: 2 }],
      }),
    );
    render(service(), fake);
    const user = userEvent.setup();

    await openTestTool(user);
    await user.click(screen.getByRole("button", { name: "Re-qualify affected leads" }));

    expect(await screen.findByText("3 queued; 2 already being qualified")).toBeTruthy();
    expect(fake.services[":slug"].requalify.$post).toHaveBeenCalledWith({
      param: { slug: "web-design" },
    });
  });

  test("the requalify line counts companies waiting for facts", async () => {
    const fake = fakeClient();
    fake.services[":slug"].requalify.$post = mock(async () =>
      reply(200, {
        queued: 2,
        skipped: [{ reason: "waiting_for_facts", count: 3 }],
      }),
    );
    render(service(), fake);
    const user = userEvent.setup();

    await openTestTool(user);
    await user.click(screen.getByRole("button", { name: "Re-qualify affected leads" }));

    expect(
      await screen.findByText("2 queued; 0 already being qualified; 3 waiting for facts"),
    ).toBeTruthy();
  });

  test("re-qualify is disabled while the rules have unsaved changes", async () => {
    const fake = render(service({ rules: [smallTeam] }));
    const user = userEvent.setup();
    await openTestTool(user);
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

  test("the help explains missing facts and has()", async () => {
    render(service());
    await userEvent.setup().click(screen.getByRole("button", { name: "How rules work" }));

    expect(screen.getAllByText(/!has\(company\.teamSize\)/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/negated comparison on a missing fact can match/)).toBeNull();
  });

  test("re-qualify is enabled after a save even when the API returns reordered rules", async () => {
    const fake = fakeClient();
    fake.services[":slug"].$patch = mock(async () =>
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

    await openTestTool(user);
    const button = screen.getByRole("button", { name: "Re-qualify affected leads" });
    expect((button as HTMLButtonElement).disabled).toBe(false);
  });
  test("an invalid LLM threshold shows under its field", async () => {
    const fake = render(service());
    const user = userEvent.setup();

    await user.clear(screen.getByLabelText("LLM threshold"));
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(screen.getByLabelText("LLM threshold").getAttribute("aria-invalid")).toBe("true"),
    );
    expect(fake.services[":slug"].$patch).not.toHaveBeenCalled();
  });

  test("Remove drops that rule", async () => {
    render(service({ rules: [smallTeam, oldSite] }));
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Remove rule 1" }));

    expect(screen.queryByRole("group", { name: "Rule 2" })).toBeNull();
    expect(
      within(screen.getByRole("group", { name: "Rule 1" })).getByLabelText("Label"),
    ).toHaveProperty("value", "Old site");
  });

  test("Cancel discards the edits and returns to the read-only view", async () => {
    render(service({ rules: [smallTeam] }));
    const user = userEvent.setup();

    await user.type(
      within(screen.getByRole("group", { name: "Rule 1" })).getByLabelText("Label"),
      "!",
    );
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    expect(screen.queryByLabelText("Label")).toBeNull();
    expect(
      within(screen.getByRole("group", { name: "Rule 1" })).getByText("Small team"),
    ).toBeTruthy();
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Edit rules of Web design" }),
    );
  });

  test("the view shows the rules as text, and Edit makes them editable with focus on the first field", async () => {
    render(service({ rules: [smallTeam, oldSite] }), fakeClient(), false);
    const user = userEvent.setup();

    expect(screen.queryByLabelText("LLM threshold")).toBeNull();
    const second = within(screen.getByRole("group", { name: "Rule 2" }));
    expect(second.getByText("Old site")).toBeTruthy();
    expect(second.getByText('s.strength == "strong"')).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add rule" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Edit rules of Web design" }));

    expect(document.activeElement).toBe(screen.getByLabelText("LLM threshold"));
    expect(screen.getByRole("button", { name: "Add rule" })).toBeTruthy();
  });

  test("a missing rule's steps are the same list in view and edit, read-only in view", async () => {
    const missing = {
      ...oldSite,
      test: { op: "missing" as const, steps: ["pages" as const] },
    };
    render(service({ rules: [missing] }), fakeClient(), false);
    const user = userEvent.setup();

    const view = screen.getByLabelText("Steps") as HTMLSelectElement;
    expect(view.disabled).toBe(true);
    expect(Array.from(view.selectedOptions, (o) => o.value)).toEqual(["pages"]);

    await user.click(screen.getByRole("button", { name: "Edit rules of Web design" }));

    const edit = screen.getByLabelText("Steps") as HTMLSelectElement;
    expect(edit.disabled).toBe(false);
    expect(Array.from(edit.selectedOptions, (o) => o.value)).toEqual(["pages"]);
  });

  test("an activated service offers Deactivate in the bar and no Delete", async () => {
    const onToggleActive = mock((_active: boolean) => {});
    render(
      service({ active: true, activatedAt: "2026-01-01T00:00:00.000Z" }),
      fakeClient(),
      true,
      () => {},
      onToggleActive,
    );

    expect(screen.queryByRole("button", { name: /Delete service/ })).toBeNull();
    await userEvent.setup().click(screen.getByRole("button", { name: "Deactivate Web design" }));

    expect(onToggleActive).toHaveBeenCalledWith(false);
  });

  test("Delete service in the bar asks the caller to delete", async () => {
    const onDelete = mock(() => {});
    render(service(), fakeClient(), true, onDelete);

    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "Delete service Web design" }));

    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  test("a saved failure shows a line and keeps the rules", async () => {
    const fake = fakeClient();
    fake.services[":slug"].$patch = mock(async () => reply(500, {}));
    render(service({ rules: [smallTeam] }), fake);
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByText("Could not save the rules.")).toBeTruthy();
    expect(screen.queryByText("Saved")).toBeNull();
  });

  test("preview with an invalid expression is not sent", async () => {
    const fake = render(service({ rules: [{ ...smallTeam, expr: "company.nope > 1" }] }));
    const user = userEvent.setup();

    await openTestTool(user);
    await user.selectOptions(await screen.findByLabelText("Company"), COMPANY_ID);
    await user.click(screen.getByRole("button", { name: "Test against company" }));

    expect(await screen.findByText("Fix the rules before testing.")).toBeTruthy();
    expect(fake.services[":slug"].rules.preview.$post).not.toHaveBeenCalled();
  });

  test("a failed preview says so", async () => {
    const fake = fakeClient();
    fake.services[":slug"].rules.preview.$post = mock(async () => reply(500, {}));
    render(service({ rules: [smallTeam] }), fake);
    const user = userEvent.setup();

    await openTestTool(user);
    await user.selectOptions(await screen.findByLabelText("Company"), COMPANY_ID);
    await user.click(screen.getByRole("button", { name: "Test against company" }));

    expect(await screen.findByText("Could not preview the rules.")).toBeTruthy();
  });

  test("the test and re-qualify blocks have their own headings", async () => {
    render(service());
    await openTestTool(userEvent.setup());

    expect(screen.getByRole("heading", { name: "Test against a company" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Saved rules on existing leads" })).toBeTruthy();
  });
  test("Remove moves focus to the next rule, else to Add rule", async () => {
    render(service({ rules: [smallTeam, oldSite] }));
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Remove rule 1" }));
    expect(document.activeElement).toBe(
      within(screen.getByRole("group", { name: "Rule 1" })).getByLabelText("Kind"),
    );

    await user.click(screen.getByRole("button", { name: "Remove rule 1" }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Add rule" }));
  });
});
