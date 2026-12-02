import { describe, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ApiClient } from "../src/api";
import { ClientProvider } from "../src/client-context";
import { StatusChangeProvider } from "../src/leads/status-change";
import { LeadView } from "../src/routes/lead";
import { reply } from "./helpers";

const ID = "6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8a11";
const DAY = 86_400_000;
const AT = "2026-11-20T10:00:00.000Z";
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();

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
    firstSeenAt: "2026-11-18T12:00:00.000Z",
    lastSeenAt: AT,
    lastEnrichedAt: AT,
    sources: [],
    signals: [{ step: "http", signals: [hosting] }],
    pages: [],
  },
  status: "ready",
  statusReason: null,
  statusAt: ago(2),
  userActed: false,
  probablyCold: false,
  probablyColdDays: 21,
  lifecycle: [
    { status: "new", days: 3, current: false },
    { status: "ready", days: 2, current: true },
  ],
  pitched: [],
  score: 80,
  topService: { slug: "devops", name: "DevOps", fitScore: 80 },
  breakdown: [{ name: "source", value: 0.5, reason: "YC directory 0.5" }],
  fits: [fit()],
  evaluations: [],
  flagCounts: { hosting: 2 },
  activeFitJobs: [],
  ...overrides,
});

const contactedLead = (overrides: Record<string, unknown> = {}) =>
  detail({
    status: "contacted",
    statusAt: ago(8),
    pitched: [{ slug: "devops", name: "DevOps" }],
    lifecycle: [
      { status: "new", days: 3, current: false },
      { status: "ready", days: 2, current: false },
      { status: "contacted", days: 8, current: true },
    ],
    ...overrides,
  });

const service = (slug: string, name: string) => ({
  slug,
  name,
  pitch: "",
  priceNotes: "",
  targetSignals: [],
  disqualifiers: [],
  priorityWeight: 1,
  active: true,
  rules: [],
  llmThreshold: 25,
});

const entry = (overrides: Record<string, unknown>) => ({
  id: crypto.randomUUID(),
  from: null,
  to: "ready",
  actor: "willy",
  reason: null,
  verdict: null,
  services: [],
  at: AT,
  ...overrides,
});

function fakeLead(
  responses: unknown[],
  log: { items: unknown[]; nextCursor: string | null }[] = [{ items: [], nextCursor: null }],
) {
  let call = 0;
  let logCall = 0;
  return {
    leads: {
      ":companyId": {
        $get: mock(async () => reply(200, responses[Math.min(call++, responses.length - 1)])),
        flags: { $post: mock(async () => reply(204)) },
        transitions: {
          $get: mock(async () => reply(200, log[Math.min(logCall++, log.length - 1)])),
          $post: mock(async () => reply(201, {})),
        },
        requalify: { $post: mock(async () => reply(200, { queued: 1, skipped: [] })) },
      },
    },
    services: {
      $get: mock(async () =>
        reply(200, [service("devops", "DevOps"), service("web", "Web performance")]),
      ),
    },
  };
}

function renderLead(fake: object) {
  const root = createRootRoute({ component: () => <LeadView id={ID} /> });
  const leads = createRoute({ getParentRoute: () => root, path: "/leads/$id" });
  const home = createRoute({ getParentRoute: () => root, path: "/leads" });
  const router = createRouter({
    routeTree: root.addChildren([leads, home]),
    history: createMemoryHistory({ initialEntries: [`/leads/${ID}`] }),
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <ClientProvider client={fake as ApiClient}>
        <StatusChangeProvider>
          <RouterProvider router={router} />
        </StatusChangeProvider>
      </ClientProvider>
    </QueryClientProvider>,
  );
}

const header = async () => within(await screen.findByRole("region", { name: "Lead header" }));
const lifecycle = () => within(screen.getByRole("region", { name: "Lifecycle" }));

describe("lead page", () => {
  test("the header shows name, domain link, service pill and status chip", async () => {
    renderLead(fakeLead([detail()]));
    const h = await header();

    expect(h.getByRole("heading", { level: 1, name: "Loman Logistics" })).toBeTruthy();
    expect(h.getByRole("link", { name: "loman.example" }).getAttribute("href")).toBe(
      "https://loman.example",
    );
    expect(h.getByText("DevOps").textContent).toContain("80");
    expect(h.getByText("ready")).toBeTruthy();
    expect(h.getByRole("link", { name: "Leads" })).toBeTruthy();
  });

  test("the score button opens the breakdown behind the score", async () => {
    renderLead(fakeLead([detail()]));
    const user = userEvent.setup();
    await user.click((await header()).getByRole("button", { name: "score 80" }));
    expect(await screen.findByText("YC directory 0.5", { exact: false })).toBeTruthy();
  });

  test("a contacted lead offers Mark replied as primary, Talking as a pill, and the rest in the menu", async () => {
    renderLead(fakeLead([contactedLead()]));
    const user = userEvent.setup();
    const h = await header();

    expect(h.getByRole("button", { name: "Mark replied" })).toBeTruthy();
    expect(h.getByRole("button", { name: "Talking" })).toBeTruthy();
    await user.click(h.getByRole("button", { name: "More statuses" }));
    const menu = await screen.findByRole("menu");
    const items = within(menu)
      .getAllByRole("menuitem")
      .map((i) => i.textContent);
    expect(items).toContain("won");
    expect(items).toContain("do not contact");
    expect(items).not.toContain("replied");
    expect(items).not.toContain("talking");
  });

  test("a do-not-contact lead offers no status actions", async () => {
    renderLead(fakeLead([detail({ status: "do_not_contact" })]));
    const h = await header();
    await h.findByText("do not contact");
    expect(h.queryByRole("button", { name: /mark|talking|more statuses/i })).toBeNull();
  });

  test("the lifecycle bar shows a segment per visited state with its days, marks the current one and hatches the next", async () => {
    renderLead(fakeLead([contactedLead()]));
    await header();
    const bar = lifecycle();
    const items = bar.getAllByRole("listitem");

    expect(items.map((i) => i.textContent)).toEqual([
      "new3 d",
      "ready2 d",
      "contacted8 d",
      "replied (next likely)",
    ]);
    expect(bar.getByRole("listitem", { current: "step" }).textContent).toContain("contacted");
    expect(bar.getByText("8 days in contacted", { exact: false })).toBeTruthy();
  });

  test("a probably-cold lead shows the flag and the threshold in the caption", async () => {
    renderLead(fakeLead([contactedLead({ probablyCold: true, statusAt: ago(30) })]));
    const h = await header();
    expect(h.getByText("probably cold")).toBeTruthy();
    expect(
      lifecycle().getByText(/flagged probably cold after 21 days without a status change/),
    ).toBeTruthy();
  });

  test("marking replied on the Lead page shows replied at once, and Undo restores contacted", async () => {
    const fake = fakeLead([contactedLead()]);
    renderLead(fake);
    const user = userEvent.setup();
    const h = await header();

    await user.click(h.getByRole("button", { name: "Mark replied" }));
    expect(h.getByText("replied")).toBeTruthy();
    expect(lifecycle().getByRole("listitem", { current: "step" }).textContent).toContain("replied");

    await user.click(
      within(screen.getByRole("region", { name: /notifications/i })).getByRole("button", {
        name: "Undo",
      }),
    );
    expect(h.getByText("contacted")).toBeTruthy();
    expect(lifecycle().getByRole("listitem", { current: "step" }).textContent).toContain(
      "contacted",
    );
    expect(fake.leads[":companyId"].transitions.$post).not.toHaveBeenCalled();
  });

  test("the lead is not refetched on focus while a move is held", async () => {
    const fake = fakeLead([contactedLead()]);
    renderLead(fake);
    const user = userEvent.setup();
    await user.click((await header()).getByRole("button", { name: "Mark replied" }));
    const before = fake.leads[":companyId"].$get.mock.calls.length;

    const logBefore = fake.leads[":companyId"].transitions.$get.mock.calls.length;

    window.dispatchEvent(new Event("visibilitychange"));
    await new Promise((r) => setTimeout(r, 20));

    expect(fake.leads[":companyId"].$get.mock.calls.length).toBe(before);
    expect(fake.leads[":companyId"].transitions.$get.mock.calls.length).toBe(logBefore);
  });

  test("the status log shows willy's and your entries with services, verdicts and reasons, newest first, and loads more", async () => {
    const page1 = {
      items: [
        entry({
          to: "contacted",
          actor: "user",
          services: [{ slug: "devops", name: "DevOps" }],
          reason: "Intro sent",
        }),
        entry({ to: "ready", services: [{ slug: "devops", name: "DevOps" }] }),
      ],
      nextCursor: "c1",
    };
    const page2 = {
      items: [entry({ to: "new", verdict: "below_cutoff" })],
      nextCursor: null,
    };
    renderLead(fakeLead([contactedLead()], [page1, page2]));
    const user = userEvent.setup();
    const log = within(await screen.findByRole("region", { name: "Status log" }));

    const entries = await log.findAllByRole("article");
    expect(entries).toHaveLength(2);
    expect(entries[0]?.textContent).toContain("pitched DevOps");
    expect(entries[0]?.textContent).toContain("Intro sent");
    expect(entries[0]?.textContent).toContain("you ·");
    expect(entries[1]?.textContent).toContain("qualified for DevOps");
    expect(entries[1]?.textContent).toContain("willy ·");

    await user.click(log.getByRole("button", { name: "Load more" }));
    const all = await log.findAllByRole("article");
    expect(all).toHaveLength(3);
    expect(all[2]?.textContent).toContain("below the cutoff");
    expect(log.queryByRole("button", { name: "Load more" })).toBeNull();
  });

  test("details list the source facts and where the lead was found, leaving out unknown facts", async () => {
    const sources = [
      {
        name: "European remote companies",
        sourceUrl: "https://src.example/1",
        facts: { teamSize: 120, country: "Italy", isHiring: true },
      },
    ];
    renderLead(fakeLead([detail({ company: { ...detail().company, sources } })]));
    const details = within(await screen.findByRole("region", { name: "Details" }));

    const terms = details.getAllByRole("term").map((t) => t.textContent);
    expect(terms).toEqual(["Company", "Website", "Region", "Size", "Hiring", "Found in"]);
    expect(details.getByText("Europe")).toBeTruthy();
    expect(details.getByText("120 people")).toBeTruthy();
    expect(details.getByText("Yes")).toBeTruthy();
    expect(details.getByText(/European remote companies · 18 Nov/)).toBeTruthy();
  });

  test("details leave out facts no source knows", async () => {
    renderLead(fakeLead([detail()]));
    const details = within(await screen.findByRole("region", { name: "Details" }));
    expect(details.getAllByRole("term").map((t) => t.textContent)).toEqual(["Company", "Website"]);
  });

  test("a long fact shows two lines and a button that opens it in a dialog", async () => {
    const long = `${"A very long source name ".repeat(8)}end`;
    const sources = [{ name: long, sourceUrl: "https://src.example/1", facts: {} }];
    const proto = HTMLElement.prototype;
    Object.defineProperty(proto, "scrollHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return (this.textContent ?? "").length > 80 ? 100 : 20;
      },
    });
    Object.defineProperty(proto, "clientHeight", { configurable: true, get: () => 40 });
    try {
      renderLead(fakeLead([detail({ company: { ...detail().company, sources } })]));
      const user = userEvent.setup();
      const details = within(await screen.findByRole("region", { name: "Details" }));

      expect(details.queryByRole("button", { name: "Loman Logistics" })).toBeNull();
      await user.click(await details.findByRole("button", { name: new RegExp(long.slice(0, 20)) }));
      const dialog = await screen.findByRole("dialog", { name: "Found in" });
      expect(within(dialog).getByText(new RegExp(`${long}`))).toBeTruthy();
    } finally {
      delete (proto as unknown as Record<string, unknown>).scrollHeight;
      delete (proto as unknown as Record<string, unknown>).clientHeight;
    }
  });

  test("the pill names the top service the API reports, not the highest raw fit", async () => {
    renderLead(
      fakeLead([
        detail({
          topService: { slug: "web", name: "Web performance", fitScore: 60 },
          fits: [fit(), fit({ serviceSlug: "web", serviceName: "Web performance", score: 60 })],
        }),
      ]),
    );
    expect((await header()).getByText("Web performance").textContent).toContain("60");
  });

  test("Mark contacted on a ready lead asks for services with the top service ticked", async () => {
    const fake = fakeLead([
      detail({ topService: { slug: "web", name: "Web performance", fitScore: 60 } }),
    ]);
    renderLead(fake);
    const user = userEvent.setup();
    const h = await header();

    await user.click(h.getByRole("button", { name: "Mark contacted" }));
    const dialog = await screen.findByRole("dialog");
    const web = await within(dialog).findByRole<HTMLInputElement>("checkbox", {
      name: "Web performance",
    });
    expect(web.checked).toBe(true);
    expect(within(dialog).getByRole<HTMLInputElement>("checkbox", { name: "DevOps" }).checked).toBe(
      false,
    );
    await user.click(within(dialog).getByRole("button", { name: "Mark contacted" }));

    expect(h.getByText("contacted")).toBeTruthy();
    expect(fake.leads[":companyId"].transitions.$post).not.toHaveBeenCalled();
  });

  test("contacted again from the header menu asks for services with the top service ticked", async () => {
    renderLead(fakeLead([contactedLead()]));
    const user = userEvent.setup();
    await user.click((await header()).getByRole("button", { name: "More statuses" }));
    await user.click(await screen.findByRole("menuitem", { name: "contacted again" }));
    const dialog = await screen.findByRole("dialog");
    const devops = await within(dialog).findByRole<HTMLInputElement>("checkbox", {
      name: "DevOps",
    });
    expect(devops.checked).toBe(true);
  });

  test("a lead fetch already under way does not overwrite a move made meanwhile", async () => {
    const fake = fakeLead([contactedLead()]);
    let release: (r: ReturnType<typeof reply>) => void = () => {};
    const first = fake.leads[":companyId"].$get.getMockImplementation();
    let calls = 0;
    fake.leads[":companyId"].$get = mock(async () => {
      calls += 1;
      if (calls === 1) return (first as () => Promise<ReturnType<typeof reply>>)();
      return new Promise<ReturnType<typeof reply>>((resolve) => {
        release = resolve;
      });
    });
    renderLead(fake);
    const user = userEvent.setup();
    const h = await header();

    window.dispatchEvent(new Event("visibilitychange"));
    await waitFor(() => expect(calls).toBe(2));
    await user.click(h.getByRole("button", { name: "Mark replied" }));
    release(reply(200, contactedLead()));
    await new Promise((r) => setTimeout(r, 20));

    expect(h.getByText("replied")).toBeTruthy();
  });

  test("a close button and a keyboard-scrollable body come with the opened text", async () => {
    const long = `${"A very long source name ".repeat(8)}end`;
    const sources = [{ name: long, sourceUrl: "https://src.example/1", facts: {} }];
    const proto = HTMLElement.prototype;
    Object.defineProperty(proto, "scrollHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return (this.textContent ?? "").length > 80 ? 100 : 20;
      },
    });
    Object.defineProperty(proto, "clientHeight", { configurable: true, get: () => 40 });
    try {
      renderLead(fakeLead([detail({ company: { ...detail().company, sources } })]));
      const user = userEvent.setup();
      const details = within(await screen.findByRole("region", { name: "Details" }));
      await user.click(await details.findByRole("button", { name: new RegExp(long.slice(0, 20)) }));
      const dialog = await screen.findByRole("dialog", { name: "Found in" });

      expect(
        within(dialog).getByRole("region", { name: "Found in" }).getAttribute("tabindex"),
      ).toBe("0");
      await user.click(within(dialog).getByRole("button", { name: "Close" }));
      expect(screen.queryByRole("dialog")).toBeNull();
    } finally {
      delete (proto as unknown as Record<string, unknown>).scrollHeight;
      delete (proto as unknown as Record<string, unknown>).clientHeight;
    }
  });

  test("the status log scrolls inside its panel with the quick-entry bar below it", async () => {
    renderLead(fakeLead([detail()]));
    const log = await screen.findByRole("region", { name: "Status log" });
    const bar = screen.getByRole("form", { name: "Add an entry" });

    expect(log.contains(bar)).toBe(false);
    expect(log.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    Object.defineProperty(log, "clientHeight", { configurable: true, value: 100 });
    Object.defineProperty(log, "scrollHeight", { configurable: true, value: 400 });
    log.scrollTop = 150;
    fireEvent.scroll(log);
    const thumb = await screen.findAllByTestId("scroll-thumb");
    expect(thumb[0]?.style.height).toBe("25px");
    expect(thumb[0]?.style.top).toBe("37.5px");
  });

  test("contacts, drafts, attachments and the quick-entry bar are present and inert", async () => {
    renderLead(fakeLead([detail()]));
    const contacts = within(await screen.findByRole("region", { name: "Contacts" }));
    expect(contacts.getByRole("button", { name: "Next sheet" }).hasAttribute("disabled")).toBe(
      true,
    );
    expect(screen.getByRole("heading", { name: "Drafts" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Your attachments" })).toBeTruthy();

    const bar = within(screen.getByRole("form", { name: "Add an entry" }));
    expect(
      bar.getByPlaceholderText("Notes and files arrive with entries").hasAttribute("disabled"),
    ).toBe(true);
    expect(bar.getByRole("button", { name: "Add entry" }).hasAttribute("disabled")).toBe(true);
  });

  test("an unknown lead says so and links back to Leads", async () => {
    const fake = fakeLead([]);
    fake.leads[":companyId"].$get = mock(async () => reply(404, { error: "not_found" }));
    renderLead(fake);
    expect(await screen.findByText("Lead not found")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Leads" })).toBeTruthy();
  });
});

describe("lead evidence", () => {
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
    await userEvent.setup().click(screen.getByRole("button", { name: "score 80" }));
    expect((await screen.findByText("fit")).closest("li")?.textContent).toBe(
      "fit 33.33: devops fit",
    );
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

  test("re-qualify queued shows while a fit job is active", async () => {
    renderLead(fakeLead([detail({ activeFitJobs: ["devops"] })]));
    expect(await screen.findByText("re-qualify queued")).toBeTruthy();
  });
});
