import { describe, expect, mock, test } from "bun:test";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LIVE } from "@willy/shared";
import { entryTime } from "../src/format";
import { reply } from "./helpers";
import {
  AT,
  ago,
  contactedLead,
  detail,
  fakeLead,
  fit,
  ID,
  renderLead,
  status,
} from "./lead-fixtures";
import { liveHub } from "./live-helpers";

const header = async () => within(await screen.findByRole("region", { name: "Lead header" }));
const lifecycle = () => within(screen.getByRole("region", { name: "Lifecycle" }));

describe("lead page", () => {
  test("Fit evaluation is its own section and Signals and links reads right after it", async () => {
    renderLead(fakeLead([detail()]));
    await screen.findByRole("region", { name: "Fit evaluation" });

    const names = screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
    expect(names).not.toContain("Evidence");
    const at = names.indexOf("Fit evaluation");
    expect(at).toBeGreaterThanOrEqual(0);
    expect(names[at + 1]).toBe("Signals and links");
  });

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

  test("the breakdown lists each rank rule, also two with the same label", async () => {
    renderLead(
      fakeLead([
        detail({
          breakdown: [
            { name: "fit", value: 80, reason: "80, no citations" },
            { name: "rule", value: 0.8, reason: "Big team" },
            { name: "rule", value: 0.9, reason: "Big team" },
          ],
        }),
      ]),
    );
    const user = userEvent.setup();
    await user.click((await header()).getByRole("button", { name: /^score/ }));
    expect(await screen.findAllByText("Big team", { exact: false })).toHaveLength(2);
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

  test("a closed lead offers Reopen as its primary action", async () => {
    for (const status of ["won", "lost", "cold", "disqualified"] as const) {
      const view = renderLead(fakeLead([detail({ status })]));
      const h = await header();
      expect(h.getByRole("button", { name: "Reopen" })).toBeTruthy();
      expect(h.queryByRole("button", { name: "Mark ready" })).toBeNull();
      view.unmount();
    }
  });

  test("a won entry in the log says what they bought", async () => {
    const page = {
      items: [status({ to: "won", actor: "user", services: [{ slug: "devops", name: "DevOps" }] })],
      nextCursor: null,
    };
    renderLead(fakeLead([contactedLead()], [page]));
    const log = within(await screen.findByRole("region", { name: "Entries" }));
    const [won] = await log.findAllByRole("article");
    expect(won?.textContent).toContain("bought DevOps");
    expect(won?.textContent).not.toContain("pitched");
  });

  test("a user's status line says who set it", async () => {
    const by = { id: crypto.randomUUID(), name: "Biff Loman" };
    const page = { items: [status({ to: "talking", actor: "user", by })], nextCursor: null };
    renderLead(fakeLead([contactedLead()], [page]));
    const log = within(await screen.findByRole("region", { name: "Entries" }));
    const [line] = await log.findAllByRole("article");
    expect(line?.textContent).toMatch(/willy · .+ · set by Biff Loman$/);
    expect(line?.firstElementChild?.textContent).toBe("w");
  });

  test("a user's move without a known user shows no set by", async () => {
    const page = {
      items: [status({ to: "talking", actor: "user" }), status({ to: "ready" })],
      nextCursor: null,
    };
    renderLead(fakeLead([contactedLead()], [page]));
    const log = within(await screen.findByRole("region", { name: "Entries" }));
    const lines = await log.findAllByRole("article");
    for (const line of lines) {
      expect(line.firstElementChild?.textContent).toBe("w");
      expect(line.textContent).toContain("willy · ");
      expect(line.textContent).not.toContain("set by");
      expect(line.textContent).not.toContain("you");
    }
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

  test("the lifecycle caption names entries and moves", async () => {
    renderLead(fakeLead([contactedLead()]));
    await header();
    expect(
      lifecycle().getByText(
        "8 days in contacted · flagged probably cold after 21 days without an entry or a move",
      ),
    ).toBeTruthy();
  });

  test("a probably-cold lead shows the flag and the threshold in the caption", async () => {
    renderLead(fakeLead([contactedLead({ probablyCold: true, statusAt: ago(30) })]));
    const h = await header();
    expect(h.getByText("probably cold")).toBeTruthy();
    expect(
      lifecycle().getByText(/flagged probably cold after 21 days without an entry or a move/),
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

    const logBefore = fake.leads[":companyId"].log.$get.mock.calls.length;

    window.dispatchEvent(new Event("visibilitychange"));
    await new Promise((r) => setTimeout(r, 20));

    expect(fake.leads[":companyId"].$get.mock.calls.length).toBe(before);
    expect(fake.leads[":companyId"].log.$get.mock.calls.length).toBe(logBefore);
  });

  test("a failed refetch keeps the page and the half-written note, and says the lead could not be refreshed", async () => {
    const fake = fakeLead([detail()]);
    renderLead(fake);
    await header();
    const bar = within(screen.getByRole("form", { name: "Add an entry" }));
    const user = userEvent.setup();
    await user.type(bar.getByRole("textbox", { name: "Note" }), "Called the CTO");
    fake.leads[":companyId"].$get.mockImplementation(async () => reply(500));

    window.dispatchEvent(new Event("visibilitychange"));

    expect(await screen.findByText("Could not refresh the lead.")).toBeTruthy();
    expect(screen.queryByText("Could not load the lead.")).toBeNull();
    expect((bar.getByRole("textbox", { name: "Note" }) as HTMLTextAreaElement).value).toBe(
      "Called the CTO",
    );
  });

  test("a lead that cannot be loaded at all shows the error", async () => {
    const fake = fakeLead([detail()]);
    fake.leads[":companyId"].$get.mockImplementation(async () => reply(500));
    renderLead(fake);
    expect(await screen.findByText("Could not load the lead.")).toBeTruthy();
  });

  test("the status log shows willy's and users' entries with services, verdicts and reasons, newest first, and loads more", async () => {
    const page1 = {
      items: [
        status({
          to: "contacted",
          actor: "user",
          services: [{ slug: "devops", name: "DevOps" }],
          reason: "Intro sent",
          by: { id: crypto.randomUUID(), name: "Linda Loman" },
        }),
        status({ to: "ready", services: [{ slug: "devops", name: "DevOps" }] }),
      ],
      nextCursor: "c1",
    };
    const page2 = {
      items: [status({ to: "new", verdict: "below_cutoff" })],
      nextCursor: null,
    };
    renderLead(fakeLead([contactedLead()], [page1, page2]));
    const user = userEvent.setup();
    const log = within(await screen.findByRole("region", { name: "Entries" }));

    const entries = await log.findAllByRole("article");
    expect(entries).toHaveLength(2);
    expect(entries[0]?.textContent).toContain("pitched DevOps");
    expect(entries[0]?.textContent).toContain("Intro sent");
    expect(entries[0]?.textContent).toContain("set by Linda Loman");
    expect(entries[1]?.textContent).toContain("qualified for DevOps");
    expect(entries[1]?.textContent).toContain("willy ·");

    await user.click(log.getByRole("button", { name: "Load more" }));
    const all = await log.findAllByRole("article");
    expect(all).toHaveLength(3);
    expect(all[2]?.textContent).toContain("below the cutoff");
    expect(log.queryByRole("button", { name: "Load more" })).toBeNull();
  });

  test("a reset in the status log says re-qualified; other user moves do not", async () => {
    const linda = { id: crypto.randomUUID(), name: "Linda Loman" };
    const page = {
      items: [
        status({ from: "talking", to: "new", actor: "user", reset: true, by: linda }),
        status({ from: "contacted", to: "talking", actor: "user", by: linda }),
      ],
      nextCursor: null,
    };
    renderLead(fakeLead([detail({ status: "new" })], [page]));
    const log = within(await screen.findByRole("region", { name: "Entries" }));

    const entries = await log.findAllByRole("article");
    expect(entries[0]?.textContent).toContain("re-qualified");
    expect(entries[1]?.textContent).not.toContain("re-qualified");
  });

  test("details list the source facts and where the lead was found, leaving out unknown facts", async () => {
    const sources = [
      {
        name: "European remote companies",
        sourceUrl: "https://src.example/1",
        facts: { teamSize: 120, country: "Italy", isHiring: true },
      },
    ];
    const facts = { teamSize: 120, region: "europe", isHiring: true };
    renderLead(fakeLead([detail({ company: { ...detail().company, sources }, facts })]));
    const details = within(await screen.findByRole("region", { name: "Details" }));

    const terms = details.getAllByRole("term").map((t) => t.textContent);
    expect(terms).toEqual(["Company", "Website", "Region", "Size", "Hiring", "Found in"]);
    expect(details.getByText("Europe")).toBeTruthy();
    expect(details.getByText("120 people")).toBeTruthy();
    expect(details.getByText("Yes")).toBeTruthy();
    expect(details.getByText(/European remote companies · 18 Nov/)).toBeTruthy();
  });

  test("the details card shows size, headquarters and founding year from the lead's facts", async () => {
    const facts = { teamSize: 2000, hqCountry: "PT", foundedYear: 2019, region: "europe" };
    renderLead(fakeLead([detail({ facts })]));
    const details = within(await screen.findByRole("region", { name: "Details" }));

    expect(details.getAllByRole("term").map((t) => t.textContent)).toEqual([
      "Company",
      "Website",
      "Region",
      "Size",
      "Headquarters",
      "Founded",
    ]);
    expect(details.getByText("2,000 people")).toBeTruthy();
    expect(details.getByText("Portugal")).toBeTruthy();
    expect(details.getByText("2019")).toBeTruthy();
  });

  describe("industry tags", () => {
    const tag = (key: string, label: string, keyword: string, origin: string, score = 0.7) => ({
      key,
      label,
      score,
      keyword,
      origin,
    });

    test("the lead page shows up to three chips with the matched-from tooltip", async () => {
      const industries = [
        tag("logistics", "Logistics", "freight", "facts_model", 0.9),
        tag("energy", "Energy", "solar", "site_meta"),
        tag("banking", "Banking", "loans", "wikidata", 0.5),
      ];
      renderLead(fakeLead([detail({ industries })]));
      const details = within(await screen.findByRole("region", { name: "Details" }));

      const chips = details.getByRole("list", { name: "Industry" });
      expect(
        within(chips)
          .getAllByRole("listitem")
          .map((c) => c.textContent),
      ).toEqual(["Logistics", "Energy", "Banking"]);
      const user = userEvent.setup();
      await user.hover(within(chips).getByText("Energy"));
      expect((await screen.findByRole("tooltip")).textContent).toBe("matched from: solar, site");
    });

    test("only the first three of more tags show as chips", async () => {
      const industries = ["a", "b", "c", "d"].map((k) =>
        tag(k, k.toUpperCase(), "word", "site_meta"),
      );
      renderLead(fakeLead([detail({ industries })]));
      const details = within(await screen.findByRole("region", { name: "Details" }));
      const chips = details.getByRole("list", { name: "Industry" });
      expect(
        within(chips)
          .getAllByRole("listitem")
          .map((c) => c.textContent),
      ).toEqual(["A", "B", "C"]);
    });

    test("a tag without a matched keyword shows its label and no tooltip", async () => {
      const industries = [
        { key: "energy", label: "Energy", score: 0.7, keyword: null, origin: null },
      ];
      renderLead(fakeLead([detail({ industries })]));
      const details = within(await screen.findByRole("region", { name: "Details" }));
      const user = userEvent.setup();
      await user.hover(details.getByText("Energy"));
      expect(screen.queryByRole("tooltip")).toBeNull();
      expect(details.getByText("Energy").getAttribute("tabindex")).toBeNull();
    });

    test("a lead without tags shows No industry yet", async () => {
      renderLead(fakeLead([detail({ industries: [] })]));
      const details = within(await screen.findByRole("region", { name: "Details" }));
      expect(details.getByText("No industry yet")).toBeTruthy();
      expect(details.queryByRole("list", { name: "Industry" })).toBeNull();
    });

    test("a live lead payload replaces the tags", async () => {
      const hub = liveHub();
      renderLead(fakeLead([detail({ industries: [] })]), "", { live: hub.value });
      const details = within(await screen.findByRole("region", { name: "Details" }));
      expect(details.getByText("No industry yet")).toBeTruthy();
      await hub.deliver(LIVE.lead(ID), {
        asOf: new Date().toISOString(),
        data: detail({ industries: [tag("energy", "Energy", "solar", "site_meta")] }),
      });
      expect(await details.findByText("Energy")).toBeTruthy();
      expect(details.queryByText("No industry yet")).toBeNull();
    });

    test("the fit card shows the snapshot's tags, not the live ones", async () => {
      const live = [tag("energy", "Energy", "solar", "site_meta")];
      const seen = [{ key: "logistics", label: "Logistics", score: 0.9 }];
      renderLead(fakeLead([detail({ industries: live, fits: [fit({ industries: seen })] })]));
      const evidence = within(await screen.findByRole("region", { name: "Fit evaluation" }));

      expect(evidence.getByText("Logistics")).toBeTruthy();
      expect(evidence.queryByText("Energy")).toBeNull();
      const details = within(screen.getByRole("region", { name: "Details" }));
      expect(details.getByText("Energy")).toBeTruthy();
      expect(details.queryByText("Logistics")).toBeNull();
    });
  });

  describe("fact signals", () => {
    const provenance = { provider: "wikidata", sources: ["https://wikidata.example/Q1"] };
    const fact = (type: string, value: Record<string, unknown>) => ({
      type,
      step: "facts",
      url: "https://wikidata.example/Q1",
      observedAt: AT,
      strength: "medium",
      value,
    });
    const withSignals = (signals: ReturnType<typeof fact>[]) =>
      detail({
        company: { ...detail().company, signals: [{ step: "facts", signals }] },
      });

    test("a team size shows its value, its provider chip and its source link", async () => {
      renderLead(fakeLead([withSignals([fact("team_size", { count: 2000, ...provenance })])]));
      const list = within(await screen.findByRole("region", { name: "Signals and links" }));

      expect(list.getByText("2,000 people")).toBeTruthy();
      expect(list.getByText("Wikidata")).toBeTruthy();
      expect(list.getByRole("link", { name: /Source of Team size/ }).getAttribute("href")).toBe(
        "https://wikidata.example/Q1",
      );
    });

    test("facts read by the Facts model name it in their provider chip", async () => {
      const sources = ["https://wikidata.example/Q1"];
      renderLead(
        fakeLead([
          withSignals([
            fact("team_size", { count: 40, provider: "search-local", sources }),
            fact("headquarters", { country: "PT", provider: "search-remote", sources }),
            fact("founded", { year: 1950, provider: "pages", sources }),
          ]),
        ]),
      );
      const list = within(await screen.findByRole("region", { name: "Signals and links" }));

      expect(list.getAllByText("Web search + Facts model")).toHaveLength(2);
      expect(list.getByText("Company pages + Facts model")).toBeTruthy();
    });

    test("a range above a thousand uses separators", async () => {
      const value = { count: 5000, min: 1001, max: 5000, ...provenance };
      renderLead(fakeLead([withSignals([fact("team_size", value)])]));
      const list = within(await screen.findByRole("region", { name: "Signals and links" }));

      expect(list.getByText("1,001–5,000 people")).toBeTruthy();
    });

    test("a range shows 11–50 people", async () => {
      const value = { count: 50, min: 11, max: 50, ...provenance };
      renderLead(fakeLead([withSignals([fact("team_size", value)])]));
      const list = within(await screen.findByRole("region", { name: "Signals and links" }));

      expect(list.getByText("11–50 people")).toBeTruthy();
    });

    test("a leader and a post render their line", async () => {
      renderLead(
        fakeLead([
          withSignals([
            fact("leader", { name: "Ada Lovelace", role: "founder", ...provenance }),
            fact("post", { platform: "hn", title: "Launch", author: "ada", role: "founder" }),
          ]),
        ]),
      );
      const list = within(await screen.findByRole("region", { name: "Signals and links" }));

      expect(list.getByText("Ada Lovelace — founder")).toBeTruthy();
      expect(list.getByRole("link", { name: /Source of Leader Ada Lovelace/i })).toBeTruthy();
      expect(list.getByText("Launch — ada (founder), hn")).toBeTruthy();
    });
  });

  test("the website in details is a link that opens in a new tab", async () => {
    renderLead(fakeLead([detail()]));
    const details = within(await screen.findByRole("region", { name: "Details" }));
    const domain = detail().company.domain;
    const link = details.getByRole("link", { name: domain });
    expect(link.getAttribute("href")).toBe(`https://${domain}`);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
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
    await act(async () => {
      release(reply(200, contactedLead()));
      await new Promise((r) => setTimeout(r, 20));
    });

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

  test("the entry log scrolls inside its panel with the quick-entry bar below it", async () => {
    renderLead(fakeLead([detail()]));
    const log = await screen.findByRole("region", { name: "Entries" });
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

  test("contacts, drafts and attachments are present", async () => {
    renderLead(fakeLead([detail()]));
    const contacts = within(await screen.findByRole("region", { name: "Contacts" }));
    expect(await contacts.findByText("No contacts yet")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Drafts" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Your attachments" })).toBeTruthy();
  });

  test("an unknown lead says so and links back to Leads", async () => {
    const fake = fakeLead([]);
    fake.leads[":companyId"].$get = mock(async () => reply(404, { error: "not_found" }));
    renderLead(fake);
    expect(await screen.findByText("Lead not found")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Leads" })).toBeTruthy();
  });
  test("a re-evaluation that is pending shows so until a payload says it is done", async () => {
    const hub = liveHub();
    const fake = fakeLead([detail({ activeFitJobs: [], evaluationPending: true })]);
    renderLead(fake, "", { live: hub.value });
    await screen.findByRole("region", { name: "Lead header" });
    expect(screen.getByText("Re-evaluating with the latest data")).toBeTruthy();
    await hub.deliver(LIVE.lead(ID), {
      asOf: new Date().toISOString(),
      data: detail({ evaluationPending: false }),
    });
    await waitFor(() => {
      if (screen.queryByText("Re-evaluating with the latest data")) throw new Error("shown");
    });
    expect(fake.leads[":companyId"].$get).toHaveBeenCalledTimes(1);
  });

  test("a re-evaluation waiting out a failure says when it is retried until a payload says it is done", async () => {
    const hub = liveHub();
    const retryAt = new Date(Date.now() + 60_000).toISOString();
    const fake = fakeLead([
      detail({ activeFitJobs: [], evaluationPending: true, evaluationRetryAt: retryAt }),
    ]);
    renderLead(fake, "", { live: hub.value });
    await screen.findByRole("region", { name: "Lead header" });
    expect(
      screen.getByText(`Re-evaluation failed; retrying at ${entryTime(retryAt)}`),
    ).toBeTruthy();
    expect(screen.queryByText("Re-evaluating with the latest data")).toBeNull();
    await hub.deliver(LIVE.lead(ID), {
      asOf: new Date().toISOString(),
      data: detail({ evaluationPending: false }),
    });
    await waitFor(() => {
      if (screen.queryByText(/Re-evaluation failed/)) throw new Error("shown");
    });
    expect(fake.leads[":companyId"].$get).toHaveBeenCalledTimes(1);
  });
});
