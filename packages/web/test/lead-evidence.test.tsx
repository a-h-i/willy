import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SignalSchema, type SnapshotRuleMissView } from "@willy/shared";
import { reply } from "./helpers";
import {
  AT,
  detail,
  fakeLead,
  fit,
  hosting,
  ID,
  renderLead,
  signalCitation,
} from "./lead-fixtures";

const page = {
  source: "page",
  url: "https://loman.example/security",
  kind: "security",
  excerpt: "We are SOC 2 Type II certified.",
  fetchedAt: AT,
};

const dns = {
  type: "cname_target",
  step: "dns",
  url: "dns://api.loman.example",
  observedAt: "2026-11-18T10:00:00.000Z",
  strength: "medium",
  value: { host: "api.loman.example", target: "x.eu-central-1.elb.amazonaws.com" },
};
const dnsCitation = signalCitation({ key: "cname:api", signal: dns });

const twoSentences = [
  { text: "Hosts on Vercel.", citations: [signalCitation()], uncited: false },
  { text: "Promises SOC 2.", citations: [page], uncited: false },
];

const scrollIntoView = mock();
const original = Element.prototype.scrollIntoView;
const originalMatchMedia = window.matchMedia;

beforeEach(() => {
  scrollIntoView.mockClear();
  Element.prototype.scrollIntoView = scrollIntoView;
});

afterEach(() => {
  Element.prototype.scrollIntoView = original;
  window.matchMedia = originalMatchMedia;
});

const evidence = async () => within(await screen.findByRole("region", { name: "Fit evaluation" }));
const reduceMotion = () => {
  window.matchMedia = ((query: string) => ({
    matches: query.includes("reduce"),
    media: query,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof window.matchMedia;
};

const devopsRules = {
  serviceSlug: "devops",
  serviceName: "DevOps",
  score: 30,
  threshold: 25,
  passed: true,
  disqualified: false,
  matches: [
    {
      ruleId: "r1",
      label: "Runs Kubernetes",
      points: 20,
      disqualify: false,
      signals: [
        { key: "cname:api", signal: dns, firstSeenAt: "2026-11-10T10:00:00.000Z", flagged: false },
      ],
      checked: [{ step: "dns", at: AT }],
    },
    {
      ruleId: "r2",
      label: "Is an agency",
      points: null,
      disqualify: true,
      signals: [],
      checked: [{ step: "http", at: AT }],
    },
  ],
  misses: [] as SnapshotRuleMissView[],
};

const missed = (
  over: Partial<SnapshotRuleMissView> & Pick<SnapshotRuleMissView, "ruleId" | "label" | "reason">,
) => ({ points: 15, disqualify: false, ...over }) as SnapshotRuleMissView;

const withMisses = (...misses: SnapshotRuleMissView[]) => ({ ...devopsRules, misses });

describe("evidence", () => {
  test("each service is an accordion item with its score and cutoff line, the top one open", async () => {
    const web = fit({
      serviceSlug: "web",
      serviceName: "Web performance",
      score: 40,
      adjustedScore: 40,
      rationale: [{ text: "Slow pages.", citations: [], uncited: true }],
    });
    renderLead(fakeLead([detail({ fits: [fit(), web], qualifyCutoff: 50 })]));
    const ev = await evidence();

    const top = ev.getByRole("button", { name: /DevOps/ });
    expect(top.getAttribute("aria-expanded")).toBe("true");
    expect(top.textContent).toContain("80");
    expect(top.textContent).toContain("ready · cutoff 50");
    const other = ev.getByRole("button", { name: /Web performance/ });
    expect(other.getAttribute("aria-expanded")).toBe("false");
    expect(other.textContent).toContain("below cutoff 50");
    expect(ev.queryByText("Slow pages.")).toBeNull();

    await userEvent.setup().click(other);
    expect(await ev.findByText("Slow pages.")).toBeTruthy();
  });

  test("a fit whose rules stopped passing, or an LLM disqualifier, says so in the header", async () => {
    const bad = fit({ serviceSlug: "a", serviceName: "Alpha", rulesPass: false, ranks: false });
    const dq = fit({
      serviceSlug: "b",
      serviceName: "Beta",
      ranks: false,
      disqualifiers: [{ text: "Agency.", citations: [signalCitation()], counts: true }],
    });
    renderLead(fakeLead([detail({ fits: [bad, dq], topService: null })]));
    const ev = await evidence();
    expect(ev.getByRole("button", { name: /Alpha/ }).textContent).toContain("rules no longer pass");
    expect(ev.getByRole("button", { name: /Beta/ }).textContent).toContain("LLM disqualified");
  });

  test("a web citation is labelled w and opens to its cited text and source", async () => {
    const web = {
      source: "web",
      key: "web:0a1b2c",
      url: "https://news.example/loman-raises",
      title: "Loman raises a seed round",
      citedText: "Loman raised a seed round in 2026.",
      researchedAt: AT,
    };
    renderLead(
      fakeLead([
        detail({
          fits: [fit({ rationale: [{ text: "Raised money.", citations: [web], uncited: false }] })],
        }),
      ]),
    );
    const ev = await evidence();

    expect(ev.getByRole("link", { name: "[w1]" })).toBeTruthy();
    await userEvent.setup().click(ev.getByRole("button", { name: /^w1 web/ }));
    expect(await ev.findByText("Loman raised a seed round in 2026.")).toBeTruthy();
    expect(ev.getByText("news.example/loman-raises")).toBeTruthy();
  });

  test("rationale sentences carry labels that match their chips, and an uncited sentence is marked", async () => {
    const rationale = [
      ...twoSentences,
      { text: "Probably growing fast.", citations: [], uncited: true },
    ];
    renderLead(fakeLead([detail({ fits: [fit({ rationale })] })]));
    const ev = await evidence();

    expect(ev.getByRole("link", { name: "[s1]" })).toBeTruthy();
    expect(ev.getByRole("link", { name: "[p1]" })).toBeTruthy();
    expect(ev.getByRole("button", { name: /^s1 Hosting/ })).toBeTruthy();
    expect(ev.getByRole("button", { name: /^p1 security/ })).toBeTruthy();
    const sentence = ev.getByText("Probably growing fast.").closest("span") as HTMLElement;
    expect(within(sentence).getByText("uncited")).toBeTruthy();
  });

  test("clicking a label opens its chip and scrolls it into view", async () => {
    renderLead(fakeLead([detail({ fits: [fit({ rationale: twoSentences })] })]));
    const ev = await evidence();
    const user = userEvent.setup();

    await user.click(ev.getByRole("link", { name: "[s1]" }));

    expect(ev.getByRole("button", { name: /^s1 Hosting/ }).getAttribute("aria-expanded")).toBe(
      "true",
    );
    await waitFor(() => expect(scrollIntoView).toHaveBeenCalledTimes(1));
    expect(scrollIntoView.mock.calls[0]?.[0]).toMatchObject({ behavior: "smooth" });
  });

  test("scrolling does not animate under reduced motion", async () => {
    reduceMotion();
    renderLead(fakeLead([detail({ fits: [fit({ rationale: twoSentences })] })]));
    await userEvent.setup().click((await evidence()).getByRole("link", { name: "[s1]" }));
    await waitFor(() => expect(scrollIntoView).toHaveBeenCalled());
    expect(scrollIntoView.mock.calls[0]?.[0]).toMatchObject({ behavior: "auto" });
  });

  test("arriving with cite opens that chip and scrolls to it", async () => {
    renderLead(
      fakeLead([detail({ fits: [fit({ rationale: twoSentences })] })]),
      "?cite=hosting:vercel|loman.example",
    );
    const ev = await evidence();
    expect(ev.getByRole("button", { name: /^s1 Hosting/ }).getAttribute("aria-expanded")).toBe(
      "true",
    );
    expect(ev.getByRole("button", { name: /^p1 security/ }).getAttribute("aria-expanded")).toBe(
      "false",
    );
    await waitFor(() => expect(scrollIntoView).toHaveBeenCalledTimes(1));
  });

  test("a web citation's stored key opens its chip", async () => {
    const web = {
      source: "web",
      key: "web:0a1b2c",
      url: "https://news.example/loman-raises",
      title: "Loman raises a seed round",
      citedText: "Loman raised a seed round in 2026.",
      researchedAt: AT,
    };
    renderLead(
      fakeLead([
        detail({
          fits: [fit({ rationale: [{ text: "Raised money.", citations: [web], uncited: false }] })],
        }),
      ]),
      "?cite=web:0a1b2c",
    );
    const ev = await evidence();
    expect(ev.getByRole("button", { name: /^w1 web/ }).getAttribute("aria-expanded")).toBe("true");
  });

  test("cite works when the latest snapshot lost its service slug", async () => {
    const entry = fit({ rationale: twoSentences });
    const broken = { ...entry, latest: { ...entry.latest, serviceSlug: "" } };
    renderLead(fakeLead([detail({ fits: [broken] })]), "?cite=hosting:vercel|loman.example");
    const ev = await evidence();
    expect(ev.getByRole("button", { name: /^s1 Hosting/ }).getAttribute("aria-expanded")).toBe(
      "true",
    );
  });

  test("a page citation can be the cite target", async () => {
    renderLead(
      fakeLead([detail({ fits: [fit({ rationale: twoSentences })] })]),
      `?cite=${encodeURIComponent(`page:${page.url}`)}`,
    );
    const ev = await evidence();
    await waitFor(() =>
      expect(ev.getByRole("button", { name: /^p1 security/ }).getAttribute("aria-expanded")).toBe(
        "true",
      ),
    );
  });

  test("a chip opens to the raw evidence, the source link, first seen and wrong?", async () => {
    renderLead(fakeLead([detail()]));
    const ev = await evidence();
    const chip = ev.getByRole("button", { name: /^s1 Hosting/ });
    expect(chip.textContent).toContain("Vercel");
    expect(ev.queryByText("Server: Vercel")).toBeNull();

    await userEvent.setup().click(chip);

    expect(ev.getByText("Server: Vercel").tagName).toBe("CODE");
    expect(ev.getByRole("link", { name: /loman\.example/ }).getAttribute("href")).toBe(
      "https://loman.example/",
    );
    expect(ev.getByText("first seen 20 Nov")).toBeTruthy();
    expect(
      ev.getByRole("button", { name: "Flag Hosting Vercel on loman.example as wrong" }),
    ).toBeTruthy();
  });

  test("a non-http source renders no link", async () => {
    const bad = signalCitation({ signal: { ...hosting, url: "javascript:alert(1)" } });
    renderLead(
      fakeLead([
        detail({ fits: [fit({ rationale: [{ text: "x", citations: [bad], uncited: false }] })] }),
      ]),
    );
    const ev = await evidence();
    await userEvent.setup().click(ev.getByRole("button", { name: /^s1 Hosting/ }));
    expect(ev.queryByRole("link", { name: /javascript/ })).toBeNull();
    expect(ev.getByText("javascript:alert(1)")).toBeTruthy();
  });

  test("wrong? posts the flag and the chip reads as flagged; pressing again unflags", async () => {
    const flagged = detail({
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
    });
    const fake = fakeLead([detail(), flagged, detail()]);
    renderLead(fake);
    const ev = await evidence();
    const user = userEvent.setup();
    await user.click(ev.getByRole("button", { name: /^s1 Hosting/ }));

    await user.click(
      ev.getByRole("button", { name: "Flag Hosting Vercel on loman.example as wrong" }),
    );
    await waitFor(() =>
      expect(fake.leads[":companyId"].flags.$post).toHaveBeenLastCalledWith({
        param: { companyId: ID },
        json: { signalKey: "hosting:vercel|loman.example", flagged: true },
      }),
    );
    const pressed = await ev.findByRole("button", {
      name: "Flag Hosting Vercel on loman.example as wrong",
      pressed: true,
    });
    expect(ev.getByRole("button", { name: /^s1 Hosting/ }).className).toContain("line-through");

    await user.click(pressed);
    await waitFor(() =>
      expect(fake.leads[":companyId"].flags.$post).toHaveBeenLastCalledWith({
        param: { companyId: ID },
        json: { signalKey: "hosting:vercel|loman.example", flagged: false },
      }),
    );
    expect(
      await ev.findByRole("button", {
        name: "Flag Hosting Vercel on loman.example as wrong",
        pressed: false,
      }),
    ).toBeTruthy();
  });

  test("a page citation has no wrong? and shows its excerpt and fetched date", async () => {
    renderLead(fakeLead([detail({ fits: [fit({ rationale: [twoSentences[1]] })] })]));
    const ev = await evidence();
    await userEvent.setup().click(ev.getByRole("button", { name: /^p1 security/ }));
    expect(ev.getByText("We are SOC 2 Type II certified.")).toBeTruthy();
    expect(ev.getByText("fetched 20 Nov")).toBeTruthy();
    expect(ev.queryByRole("button", { name: /wrong/ })).toBeNull();
  });

  test("claims list each cited sentence once with its chips, disqualifiers show not counted", async () => {
    const disqualifiers = [
      { text: "Agency, not a product company.", citations: [], counts: false },
      { text: "Only hires interns.", citations: [dnsCitation], counts: true },
    ];
    renderLead(
      fakeLead([detail({ fits: [fit({ rationale: twoSentences, disqualifiers, ranks: false })] })]),
    );
    const ev = await evidence();
    expect(ev.getAllByRole("button", { name: /^s1 Hosting/ })).toHaveLength(1);
    const uncounted = ev.getByText("Agency, not a product company.").closest("li") as HTMLElement;
    expect(within(uncounted).getByText("not counted")).toBeTruthy();
    const counted = ev.getByText("Only hires interns.").closest("li") as HTMLElement;
    expect(within(counted).getByRole("button", { name: /^s2 CNAME target/ })).toBeTruthy();
  });

  test("a fit's citation count and adjusted score are summarised", async () => {
    renderLead(fakeLead([detail({ fits: [fit({ adjustedScore: 53.333333333333336 })] })]));
    const ev = await evidence();
    expect(ev.getByText(/2 of 3 citations hold/)).toBeTruthy();
    expect(ev.getByText(/adjusted 53\.33/)).toBeTruthy();
    expect(ev.getByText(/qwen3 · prompt 1 0000000000000000/)).toBeTruthy();
  });

  test('a v3 fit shows "1 strong, 1 partial of 4 targets" and its targets', async () => {
    const ratings = [
      { target: "Runs Kubernetes", evidence: "strong", citations: [] },
      { target: "Hiring platform engineers", evidence: "partial", citations: [] },
      { target: "Multi-region", evidence: "none", citations: [] },
      { target: "SOC 2", evidence: "none", citations: [] },
    ];
    renderLead(
      fakeLead([detail({ fits: [fit({ ratings, score: 42, promptVersion: "qualify-v3" })] })]),
    );
    const ev = await evidence();
    expect(ev.getByText("1 strong, 1 partial of 4 targets")).toBeTruthy();
    const targets = ev.getByRole("list", { name: "Targets" });
    expect(
      within(targets)
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual([
      "Runs Kubernetes — strong",
      "Hiring platform engineers — partial",
      "Multi-region — none",
      "SOC 2 — none",
    ]);
  });

  test("a target shows five citations and expands to the rest and back", async () => {
    const cites = Array.from({ length: 6 }, (_, i) => signalCitation({ key: `hosting:k${i}` }));
    const ratings = [{ target: "Runs Kubernetes", evidence: "strong", citations: cites }];
    renderLead(
      fakeLead([
        detail({ fits: [fit({ rationale: [], ratings, score: 42, promptVersion: "qualify-v3" })] }),
      ]),
    );
    const ev = await evidence();
    const item = within(ev.getByRole("list", { name: "Targets" })).getByRole("listitem");
    expect(item.textContent).toContain("[s5]");
    expect(item.textContent).not.toContain("[s6]");
    const user = userEvent.setup();
    const toggle = within(item).getByRole("button", { name: "+1 more" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await user.click(toggle);
    expect(item.textContent).toContain("[s6]");
    expect(
      within(item).getByRole("button", { name: "show fewer" }).getAttribute("aria-expanded"),
    ).toBe("true");
    await user.click(within(item).getByRole("button", { name: "show fewer" }));
    await waitFor(() => expect(item.textContent?.includes("[s6]")).toBe(false));
  });

  test("a v2 fit shows no ratings line", async () => {
    renderLead(fakeLead([detail({ fits: [fit({ promptVersion: "qualify-v2" })] })]));
    const ev = await evidence();
    expect(ev.getByText(/2 of 3 citations hold/)).toBeTruthy();
    expect(ev.queryByText(/ of \d+ targets$/)).toBeNull();
    expect(ev.queryByRole("list", { name: "Targets" })).toBeNull();
  });

  test("a fit with no ratings shows no ratings line", async () => {
    renderLead(fakeLead([detail({ fits: [fit({ ratings: [], promptVersion: "qualify-v3" })] })]));
    const ev = await evidence();
    expect(ev.getByText(/2 of 3 citations hold/)).toBeTruthy();
    expect(ev.queryByText(/ of \d+ targets$/)).toBeNull();
    expect(ev.queryByRole("list", { name: "Targets" })).toBeNull();
  });

  test('a fit citing only pages shows "1 of 1 citations hold"', async () => {
    renderLead(
      fakeLead([
        detail({
          fits: [fit({ citationsHeld: 1, citationsTotal: 1, rationale: [twoSentences[1]] })],
        }),
      ]),
    );
    expect(await (await evidence()).findByText(/1 of 1 citations hold/)).toBeTruthy();
  });

  test('a fit without citations shows "no citations"', async () => {
    renderLead(
      fakeLead([
        detail({
          fits: [
            fit({
              citationsHeld: 0,
              citationsTotal: 0,
              rationale: [{ text: "Seems busy.", citations: [], uncited: true }],
            }),
          ],
        }),
      ]),
    );
    expect(await (await evidence()).findByText(/no citations/)).toBeTruthy();
  });

  test("a disqualifier citing only a page does not disqualify (deferred)", async () => {
    const disqualifiers = [{ text: "Only hires interns.", citations: [page], counts: false }];
    renderLead(fakeLead([detail({ fits: [fit({ disqualifiers })] })]));
    const ev = await evidence();
    const uncounted = ev.getByText("Only hires interns.").closest("li") as HTMLElement;
    expect(within(uncounted).getByText("not counted")).toBeTruthy();
    expect(within(uncounted).getByRole("button", { name: /security/ })).toBeTruthy();
  });

  test("rule matches list label, points and signals", async () => {
    renderLead(fakeLead([detail({ fits: [fit({ rules: devopsRules })] })]));
    const ev = await evidence();
    const matched = ev.getByText("Runs Kubernetes").closest("li") as HTMLElement;
    expect(matched.textContent).toContain("20 points");
    expect(within(matched).getByRole("button", { name: /CNAME target/ })).toBeTruthy();
    const dq = ev.getByText("Is an agency").closest("li") as HTMLElement;
    expect(dq.textContent).toContain("disqualifies");
    expect(dq.textContent).toContain("matched");
    expect(dq.textContent).toContain("none found after http");
    expect(dq.textContent).not.toContain("not matched");
  });

  test("a matched rank rule says its factor and a missed one says it did not apply", async () => {
    const rules = {
      ...withMisses(
        missed({
          ruleId: "m2",
          label: "Far away",
          points: null,
          rank: 0.8,
          reason: { kind: "none" },
        }),
      ),
      matches: [
        {
          ruleId: "m1",
          label: "Big team",
          points: null,
          disqualify: false,
          rank: 0.7,
          signals: [],
          checked: [],
        },
      ],
    };
    renderLead(fakeLead([detail({ fits: [fit({ rules })] })]));
    const ev = await evidence();
    expect((ev.getByText("Big team").closest("li") as HTMLElement).textContent).toContain(
      "rank ×0.7",
    );
    expect((ev.getByText("Far away").closest("li") as HTMLElement).textContent).toContain(
      "no match · rank ×0.8 not applied",
    );
  });

  test("a missed points rule says no match and how many points it would give", async () => {
    const rules = withMisses(
      missed({ ruleId: "m1", label: "Hiring for SOC 2", points: 30, reason: { kind: "none" } }),
    );
    renderLead(fakeLead([detail({ fits: [fit({ rules: rules })] })]));
    const ev = await evidence();
    const item = ev.getByText("Hiring for SOC 2").closest("li") as HTMLElement;
    expect(item.textContent).toContain("no match · 0 of 30 points");
  });

  test("an atLeast near miss shows the signals it found out of those needed", async () => {
    const found = {
      key: "cname:api",
      signal: SignalSchema.parse(dns),
      firstSeenAt: "2026-11-10T10:00:00.000Z",
      flagged: false,
    };
    const rules = withMisses(
      missed({
        ruleId: "m1",
        label: "Many mail hosts",
        points: 20,
        reason: { kind: "short", needed: 3, found: 2, signals: [found] },
      }),
    );
    renderLead(fakeLead([detail({ fits: [fit({ rules: rules })] })]));
    const ev = await evidence();
    const item = ev.getByText("Many mail hosts").closest("li") as HTMLElement;
    expect(item.textContent).toContain("found 2 of 3");
    expect(within(item).getByRole("button", { name: /CNAME target/ })).toBeTruthy();
  });

  test("a rule waiting on enrichment says it is not checked yet, not that it missed", async () => {
    const rules = withMisses(
      missed({
        ruleId: "m1",
        label: "No status page",
        reason: { kind: "pending", steps: ["pages"] },
      }),
    );
    renderLead(fakeLead([detail({ fits: [fit({ rules: rules })] })]));
    const ev = await evidence();
    const item = ev.getByText("No status page").closest("li") as HTMLElement;
    expect(item.textContent).toContain("not checked yet");
    expect(item.textContent).not.toContain("no match");
  });

  test("a disqualify rule that did not fire says not triggered", async () => {
    const rules = withMisses(
      missed({
        ruleId: "m1",
        label: "Too big",
        points: null,
        disqualify: true,
        reason: { kind: "fact", known: true },
      }),
    );
    renderLead(fakeLead([detail({ fits: [fit({ rules: rules })] })]));
    const ev = await evidence();
    const item = ev.getByText("Too big").closest("li") as HTMLElement;
    expect(item.textContent).toContain("not triggered");
  });

  test("a disqualify rule on an unknown fact says the fact is unknown", async () => {
    const rules = withMisses(
      missed({
        ruleId: "m1",
        label: "Too big",
        points: null,
        disqualify: true,
        reason: { kind: "fact", known: false },
      }),
    );
    renderLead(fakeLead([detail({ fits: [fit({ rules: rules })] })]));
    const item = (await evidence()).getByText("Too big").closest("li") as HTMLElement;
    expect(item.textContent).toContain("fact unknown · not triggered");
  });

  test("matches are listed before misses", async () => {
    const rules = withMisses(
      missed({ ruleId: "m1", label: "Hiring for SOC 2", reason: { kind: "none" } }),
    );
    renderLead(fakeLead([detail({ fits: [fit({ rules: rules })] })]));
    const ev = await evidence();
    const labels = ev.getAllByRole("listitem").map((li) => li.textContent ?? "");
    const at = (text: string) => labels.findIndex((t) => t.includes(text));
    expect(at("Hiring for SOC 2")).toBeGreaterThan(at("Is an agency"));
  });

  test("a rule match's chip opens to the signal's first-seen date", async () => {
    renderLead(fakeLead([detail({ fits: [fit({ rules: devopsRules })] })]));
    const ev = await evidence();
    await userEvent.setup().click(ev.getByRole("button", { name: /CNAME target/ }));
    expect(ev.getByText("first seen 10 Nov")).toBeTruthy();
  });

  test("each service trigger sits inside a heading", async () => {
    renderLead(fakeLead([detail()]));
    const ev = await evidence();
    const heading = ev.getByRole("heading", { name: /DevOps/ });
    expect(within(heading).getByRole("button", { name: /DevOps/ })).toBeTruthy();
  });

  test("focus moves to the chip a citation link opened", async () => {
    renderLead(fakeLead([detail({ fits: [fit({ rationale: twoSentences })] })]));
    const ev = await evidence();
    await userEvent.setup().click(ev.getByRole("link", { name: "[s1]" }));
    await waitFor(() =>
      expect(document.activeElement).toBe(ev.getByRole("button", { name: /^s1 Hosting/ })),
    );
  });

  test("a flagged chip says flagged in text while closed", async () => {
    const flagged = signalCitation({ flagged: true });
    renderLead(
      fakeLead([
        detail({
          fits: [fit({ rationale: [{ text: "x", citations: [flagged], uncited: false }] })],
        }),
      ]),
    );
    const ev = await evidence();
    expect(ev.getByRole("button", { name: /^s1 Hosting.*flagged/ })).toBeTruthy();
  });

  test("a service with rules and no fit shows its rule matches only", async () => {
    renderLead(
      fakeLead([
        detail({
          fits: [],
          topService: null,
          evaluations: [{ ...devopsRules, serviceSlug: "sec", serviceName: "Security" }],
        }),
      ]),
    );
    const ev = await evidence();
    const item = ev.getByRole("button", { name: /Security/ });
    await userEvent.setup().click(item);
    expect(ev.getByText("Runs Kubernetes")).toBeTruthy();
    expect(ev.queryByText("Claims")).toBeNull();
  });

  test("re-qualify posts and reports what was queued and skipped", async () => {
    const fake = fakeLead([detail({ activeFitJobs: ["devops"] })]);
    fake.leads[":companyId"].requalify.$post.mockImplementation(async () =>
      reply(200, { queued: 1, skipped: [{ service: "web", reason: "running" }] }),
    );
    renderLead(fake);
    const ev = await evidence();
    expect(ev.getByText("re-qualify queued")).toBeTruthy();

    await userEvent.setup().click(ev.getByRole("button", { name: "Re-qualify" }));

    expect(await ev.findByText("1 queued; web: already being qualified")).toBeTruthy();
    expect(fake.leads[":companyId"].requalify.$post).toHaveBeenCalledWith({
      param: { companyId: ID },
      json: {},
    });
  });

  test("a lead in talking asks before re-qualifying and cancelling sends nothing", async () => {
    const fake = fakeLead([detail({ status: "talking", prospect: false })]);
    renderLead(fake);
    const ev = await evidence();
    const user = userEvent.setup();

    await user.click(ev.getByRole("button", { name: "Re-qualify" }));
    const dialog = await screen.findByRole("dialog", { name: "Re-qualify this lead?" });
    expect(
      within(dialog).getByText(
        "It goes back to new and is assessed again from scratch. Its history and old fits are kept.",
      ),
    ).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(screen.queryByRole("dialog")?.textContent).toBeUndefined());
    expect(fake.leads[":companyId"].requalify.$post).not.toHaveBeenCalled();
  });

  test("a lead in talking re-qualifies once confirmed", async () => {
    const fake = fakeLead([detail({ status: "talking", prospect: false })]);
    fake.leads[":companyId"].requalify.$post.mockImplementation(async () =>
      reply(200, { queued: 1, skipped: [] }),
    );
    renderLead(fake);
    const ev = await evidence();
    const user = userEvent.setup();

    await user.click(ev.getByRole("button", { name: "Re-qualify" }));
    const dialog = await screen.findByRole("dialog", { name: "Re-qualify this lead?" });
    await user.click(within(dialog).getByRole("button", { name: "Re-qualify" }));

    expect(await ev.findByText("1 queued")).toBeTruthy();
    expect(fake.leads[":companyId"].requalify.$post).toHaveBeenCalledTimes(1);
  });

  test("a prospect re-qualifies without a dialog", async () => {
    const fake = fakeLead([detail({ status: "cold", prospect: true })]);
    fake.leads[":companyId"].requalify.$post.mockImplementation(async () =>
      reply(200, { queued: 1, skipped: [] }),
    );
    renderLead(fake);
    const ev = await evidence();

    await userEvent.setup().click(ev.getByRole("button", { name: "Re-qualify" }));

    expect(await ev.findByText("1 queued")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("the drafts placeholder sits beside the evidence", async () => {
    renderLead(fakeLead([detail()]));
    const ev = await evidence();
    expect(ev.queryByText("Drafts")).toBeNull();
    expect(screen.getByRole("heading", { name: "Drafts" })).toBeTruthy();
  });
});

describe("signals and links", () => {
  const company = (overrides: Record<string, unknown> = {}) => ({
    ...detail().company,
    sources: [{ name: "YC directory", sourceUrl: "https://yc.example/loman", facts: {} }],
    signals: [
      { step: "dns", signals: [dns] },
      { step: "http", signals: [hosting] },
      { step: "pages", signals: [] },
      {
        step: "subdomains",
        signals: [
          {
            type: "subdomain",
            step: "subdomains",
            url: "https://status.loman.example/",
            observedAt: "2026-11-25T10:00:00.000Z",
            strength: "weak",
            value: { host: "status.loman.example", kind: "status" },
          },
        ],
      },
    ],
    pages: [{ url: "https://loman.example/trust", kind: "trust", fetchedAt: AT, chars: 1200 }],
    ...overrides,
  });

  test("signals are grouped by step with dates, links and pages are listed, and Re-enrich posts", async () => {
    const fake = fakeLead([detail({ company: company() })]);
    renderLead(fake);
    const sig = within(await screen.findByRole("region", { name: "Signals and links" }));

    const dnsGroup = sig.getByText("dns").closest("div") as HTMLElement;
    expect(within(dnsGroup).getByText(/api\.loman\.example → x\.eu-central-1/)).toBeTruthy();
    expect(within(dnsGroup).getByText("18 Nov")).toBeTruthy();
    expect(sig.getByText("Vercel on loman.example")).toBeTruthy();
    expect(sig.queryByText("pages")).toBeNull();

    expect(sig.getByRole("link", { name: "YC directory" }).getAttribute("href")).toBe(
      "https://yc.example/loman",
    );
    expect(sig.getByRole("link", { name: "status.loman.example" }).getAttribute("href")).toBe(
      "https://status.loman.example/",
    );
    expect(sig.getByRole("link", { name: "loman.example/trust" }).getAttribute("href")).toBe(
      "https://loman.example/trust",
    );

    await userEvent.setup().click(sig.getByRole("button", { name: "Re-enrich" }));
    await waitFor(() =>
      expect(fake.companies[":id"].enrich.$post).toHaveBeenCalledWith({ param: { id: ID } }),
    );
    expect(await sig.findByText("Enrichment queued")).toBeTruthy();
  });
  test("a sitemap page is shown as its title and relative path", async () => {
    const page = (url: string, title?: string) => ({
      type: "page",
      step: "pages",
      url,
      observedAt: AT,
      strength: "strong",
      value: { kind: "sitemap", ...(title ? { title } : {}) },
    });
    const base = company();
    renderLead(
      fakeLead([
        detail({
          company: {
            ...base,
            signals: [
              ...base.signals.filter((g) => g.step !== "pages"),
              {
                step: "pages",
                signals: [
                  page("https://loman.example/blog/hello", "Hello post"),
                  page("https://loman.example/untitled"),
                  page("https://blog.loman.example/x"),
                ],
              },
            ],
            pages: [
              { url: "https://loman.example/blog/hello", kind: "sitemap", fetchedAt: AT, chars: 9 },
              { url: "https://loman.example/untitled", kind: "sitemap", fetchedAt: AT, chars: 9 },
              { url: "https://blog.loman.example/x", kind: "sitemap", fetchedAt: AT, chars: 9 },
            ],
          },
        }),
      ]),
    );
    const sig = within(await screen.findByRole("region", { name: "Signals and links" }));
    const titled = sig.getByRole("link", { name: "Hello post /blog/hello" });
    expect(titled.getAttribute("href")).toBe("https://loman.example/blog/hello");
    expect(sig.getByRole("link", { name: "/untitled" })).toBeTruthy();
    expect(sig.getByRole("link", { name: "blog.loman.example/x" }).getAttribute("href")).toBe(
      "https://blog.loman.example/x",
    );
  });

  test("search pages are listed apart from fetched pages", async () => {
    const pages = [
      { url: "https://loman.example/trust", kind: "trust", fetchedAt: AT, chars: 1200 },
      {
        url: "https://directory.example/loman",
        kind: "search",
        fetchedAt: AT,
        chars: 900,
      },
    ];
    renderLead(fakeLead([detail({ company: company({ pages }) })]));
    const sig = within(await screen.findByRole("region", { name: "Signals and links" }));

    const fetched = sig.getByText("fetched").parentElement as HTMLElement;
    const searched = sig.getByText("search results").parentElement as HTMLElement;
    expect(
      within(fetched)
        .getAllByRole("link")
        .map((l) => l.textContent),
    ).toEqual(["loman.example/trust"]);
    expect(
      within(searched)
        .getAllByRole("link")
        .map((l) => l.getAttribute("href")),
    ).toEqual(["https://directory.example/loman"]);
  });
});

describe("research on the fit card", () => {
  test("a web citation shows w1 with its host and no wrong? button", async () => {
    const web = {
      source: "web",
      key: "web:0a1b2c",
      url: "https://acme.io/a",
      title: "Acme home",
      citedText: "Acme builds robots.",
      researchedAt: AT,
    };
    renderLead(
      fakeLead([
        detail({
          fits: [
            fit({ rationale: [{ text: "Builds robots.", citations: [web], uncited: false }] }),
          ],
        }),
      ]),
    );
    const ev = await evidence();
    const chip = ev.getByRole("button", { name: /^w1 web/ });
    await userEvent.setup().click(chip);
    const card = chip.closest("div") as HTMLElement;
    expect(await ev.findByText("acme.io/a")).toBeTruthy();
    expect(card.textContent).not.toContain("wrong?");
    expect(ev.queryByRole("button", { name: /wrong\?/ })).toBeNull();
  });

  test("a fit made while research waits carries the Not researched tag; one made with research off does not", async () => {
    renderLead(fakeLead([detail({ fits: [fit({ research: { state: "waiting" } })] })]));
    const ev = await evidence();
    expect(ev.getByText("Not researched")).toBeTruthy();
  });

  test("a fit made with research off has no Not researched tag", async () => {
    renderLead(fakeLead([detail({ fits: [fit({ research: { state: "none" } })] })]));
    const ev = await evidence();
    expect(ev.queryByText("Not researched")).toBeNull();
  });

  test("an unresearched rule miss says research has not run", async () => {
    const rules = withMisses(
      missed({
        ruleId: "u1",
        label: "Uses LLM APIs",
        disqualify: true,
        reason: { kind: "unresearched" },
      }),
    );
    renderLead(fakeLead([detail({ fits: [fit({ rules })] })]));
    const ev = await evidence();
    const li = ev.getByText("Uses LLM APIs").closest("li") as HTMLElement;
    expect(li.textContent).toContain("not researched yet");
    expect(li.textContent).not.toContain("disqualifies");
  });
});
