import { describe, expect, mock, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ProfilesSection } from "../src/offer/profiles/profiles-section";
import { ServicesSection } from "../src/offer/services/services-section";
import { WhoWeAre } from "../src/offer/who-we-are";
import { renderWithClient, reply } from "./helpers";

const STAMP = "2026-12-01T09:30:00.000Z";
const BIFF = { id: "b1ff", name: "Biff Loman" };

const who = (over: Record<string, unknown> = {}) => ({
  text: "We fix sites.",
  updatedAt: STAMP,
  updatedBy: { id: "11da", name: "Linda Loman" },
  updatedVia: "web",
  ...over,
});

const profile = (over: Record<string, unknown> = {}) => ({
  id: "6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8a11",
  name: "Scaling SaaS",
  sizeMin: 10,
  sizeMax: 200,
  regions: ["DE"],
  stages: [],
  industries: [],
  roleKinds: ["technical"],
  titles: ["cto"],
  pains: [],
  triggers: [],
  services: [{ slug: "ops", name: "Ops audit" }],
  updatedAt: STAMP,
  updatedBy: BIFF,
  updatedVia: "claude-desktop",
  ...over,
});

const service = (over: Record<string, unknown> = {}) => ({
  slug: "ops",
  name: "Ops audit",
  pitch: "",
  priceNotes: "",
  targetSignals: [],
  disqualifiers: [],
  priorityWeight: 0.5,
  active: false,
  activatedAt: null,
  rules: [],
  llmThreshold: 25,
  updatedAt: STAMP,
  updatedBy: null,
  updatedVia: null,
  profiles: [],
  ...over,
});

function fakeClient(
  over: {
    who?: unknown;
    profiles?: unknown[];
    put?: unknown;
    post?: unknown;
    patch?: unknown;
  } = {},
) {
  return {
    offer: {
      "who-we-are": {
        $get: mock(async () => reply(200, over.who ?? null)),
        $put: mock(async () => over.put ?? reply(200, who())),
      },
      profiles: {
        $get: mock(async () => reply(200, over.profiles ?? [])),
        $post: mock(async () => over.post ?? reply(201, profile())),
        ":id": {
          $patch: mock(async () => over.patch ?? reply(200, profile())),
          $delete: mock(async () => reply(204)),
        },
      },
    },
    services: {
      $get: mock(async () =>
        reply(200, [service(), service({ slug: "mail", name: "Mail review" })]),
      ),
    },
  };
}

describe("who we are", () => {
  test("Who we are counts characters and refuses 4 001 before sending", async () => {
    const fake = fakeClient();
    renderWithClient(<WhoWeAre />, fake);
    const user = userEvent.setup();

    const text = await screen.findByLabelText("Who we are");
    await user.type(text, "abc");
    expect(screen.getByText("3 / 4 000")).toBeTruthy();
    fireEvent.change(text, { target: { value: "x".repeat(4001) } });
    expect(screen.getByText("4 001 / 4 000")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(text.getAttribute("aria-invalid")).toBe("true"));
    expect(fake.offer["who-we-are"].$put).not.toHaveBeenCalled();
  });

  test("saving Who we are sends the loaded stamp as basedOn", async () => {
    const fake = fakeClient({ who: who() });
    renderWithClient(<WhoWeAre />, fake);
    const user = userEvent.setup();

    const text = (await screen.findByDisplayValue("We fix sites.")) as HTMLTextAreaElement;
    await user.type(text, " Fast.");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fake.offer["who-we-are"].$put).toHaveBeenCalledTimes(1));
    expect(fake.offer["who-we-are"].$put).toHaveBeenCalledWith({
      json: { text: "We fix sites. Fast.", basedOn: STAMP },
    });
    expect(await screen.findByText("Saved")).toBeTruthy();
    expect(screen.getByText(/^Last changed .+ by Linda Loman via web$/)).toBeTruthy();
  });
});

describe("who we are conflicts", () => {
  test("a changed_since reply on Who we are offers Reload, which keeps the typed text and focuses it", async () => {
    const fake = fakeClient({
      who: who(),
      put: reply(409, {
        error: "changed_since",
        by: BIFF,
        at: "2026-12-02T08:00:00.000Z",
        via: "claude-desktop",
      }),
    });
    renderWithClient(<WhoWeAre />, fake);
    const user = userEvent.setup();

    const text = (await screen.findByDisplayValue("We fix sites.")) as HTMLTextAreaElement;
    await user.type(text, " Fast.");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(
      await screen.findByText(/^Changed by Biff Loman at .+ via claude-desktop$/),
    ).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Reload" }));

    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Reload" })?.textContent).toBeUndefined(),
    );
    expect(text.value).toBe("We fix sites. Fast.");
    expect(document.activeElement).toBe(text);
  });
});

describe("customer profiles", () => {
  test("a profile form sends its services as slugs and lists entries one per line", async () => {
    const fake = fakeClient();
    renderWithClient(<ProfilesSection />, fake);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Add profile" }));
    const form = within(await screen.findByRole("dialog", { name: "Add profile" }));
    await user.type(form.getByLabelText("Name"), "Scaling SaaS");
    await user.type(form.getByLabelText("Minimum size"), "10");
    await user.type(form.getByLabelText("Regions"), "DE{enter}AT");
    await user.type(form.getByLabelText("Titles"), "cto{enter}vp eng{enter}");
    await user.click(form.getByRole("checkbox", { name: "Technical" }));
    await user.click(await form.findByRole("checkbox", { name: "Ops audit" }));
    await user.click(form.getByRole("button", { name: "Add profile" }));

    await waitFor(() => expect(fake.offer.profiles.$post).toHaveBeenCalledTimes(1));
    expect(fake.offer.profiles.$post).toHaveBeenCalledWith({
      json: {
        name: "Scaling SaaS",
        sizeMin: 10,
        sizeMax: null,
        regions: ["DE", "AT"],
        stages: [],
        industries: [],
        roleKinds: ["technical"],
        titles: ["cto", "vp eng"],
        pains: [],
        triggers: [],
        serviceSlugs: ["ops"],
      },
    });
  });

  test("regions typed as lower-case codes or country names are sent as codes", async () => {
    const fake = fakeClient();
    renderWithClient(<ProfilesSection />, fake);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Add profile" }));
    const form = within(await screen.findByRole("dialog", { name: "Add profile" }));
    await user.type(form.getByLabelText("Name"), "Scaling SaaS");
    await user.type(form.getByLabelText("Regions"), "de{enter}Austria");
    await user.click(form.getByRole("button", { name: "Add profile" }));

    await waitFor(() => expect(fake.offer.profiles.$post).toHaveBeenCalledTimes(1));
    const [call] = fake.offer.profiles.$post.mock.calls[0] as unknown as [
      { json: { regions: string[] } },
    ];
    expect(call.json.regions).toEqual(["DE", "AT"]);
  });

  test("a region that is not a country code shows under Regions before sending", async () => {
    const fake = fakeClient();
    renderWithClient(<ProfilesSection />, fake);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Add profile" }));
    const form = within(await screen.findByRole("dialog", { name: "Add profile" }));
    await user.type(form.getByLabelText("Name"), "Scaling SaaS");
    await user.type(form.getByLabelText("Regions"), "Atlantis");
    await user.click(form.getByRole("button", { name: "Add profile" }));

    await waitFor(() =>
      expect(form.getByLabelText("Regions").getAttribute("aria-invalid")).toBe("true"),
    );
    expect(fake.offer.profiles.$post).not.toHaveBeenCalled();
  });

  test("an unknown service in the API's reply shows under Services", async () => {
    const fake = fakeClient({
      post: reply(400, {
        error: "invalid",
        issues: [{ path: ["serviceSlugs"], message: "Unknown service: ops" }],
      }),
    });
    renderWithClient(<ProfilesSection />, fake);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Add profile" }));
    const form = within(await screen.findByRole("dialog", { name: "Add profile" }));
    await user.type(form.getByLabelText("Name"), "Scaling SaaS");
    await user.click(await form.findByRole("checkbox", { name: "Ops audit" }));
    await user.click(form.getByRole("button", { name: "Add profile" }));

    expect(await form.findByText("Unknown service: ops")).toBeTruthy();
  });

  test("Delete is only inside the expanded profile and still asks to confirm", async () => {
    const fake = fakeClient({ profiles: [profile()] });
    renderWithClient(<ProfilesSection />, fake);
    const user = userEvent.setup();

    expect(await screen.findByText("Scaling SaaS")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Delete Scaling SaaS" })).toBeNull();
    await user.click(await screen.findByRole("button", { name: "Scaling SaaS" }));
    await user.click(await screen.findByRole("button", { name: "Delete Scaling SaaS" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Delete Scaling SaaS?" }));
    await user.click(dialog.getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(screen.queryByRole("dialog")?.textContent).toBeUndefined());
    expect(fake.offer.profiles[":id"].$delete).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Delete Scaling SaaS" }));
    await user.click(
      within(await screen.findByRole("dialog", { name: "Delete Scaling SaaS?" })).getByRole(
        "button",
        { name: "Delete profile" },
      ),
    );
    await waitFor(() => expect(fake.offer.profiles[":id"].$delete).toHaveBeenCalledTimes(1));
  });

  test("a collapsed profile shows its region count, not the codes", async () => {
    const regions = ["DE", "AT", "CH", "FR", "ES"];
    renderWithClient(<ProfilesSection />, fakeClient({ profiles: [profile({ regions })] }));

    const row = within((await screen.findByText("Scaling SaaS")).closest("li") as HTMLElement);
    expect(row.getByText("5 countries")).toBeTruthy();
    expect(row.queryByText(/DE/)).toBeNull();
    expect(row.getByRole("button", { name: "Scaling SaaS" }).getAttribute("aria-expanded")).toBe(
      "false",
    );
  });

  test("a collapsed profile with three or fewer regions lists the codes", async () => {
    renderWithClient(
      <ProfilesSection />,
      fakeClient({ profiles: [profile({ regions: ["DE", "AT"] })] }),
    );

    expect(await screen.findByText("DE, AT")).toBeTruthy();
  });

  test("expanding a profile shows its pains and triggers and saves edits in place", async () => {
    const fake = fakeClient({
      profiles: [profile({ pains: ["slow deploys"], triggers: ["new CTO"] })],
    });
    renderWithClient(<ProfilesSection />, fake);
    const user = userEvent.setup();

    const toggle = await screen.findByRole("button", { name: "Scaling SaaS" });
    await user.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect((screen.getByLabelText("Pains") as HTMLTextAreaElement).value).toBe("slow deploys");
    expect((screen.getByLabelText("Triggers") as HTMLTextAreaElement).value).toBe("new CTO");
    expect(screen.queryByText("Unsaved changes")).toBeNull();

    await user.type(screen.getByLabelText("Pains"), "{enter}outages");
    expect(screen.getByText("Unsaved changes")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fake.offer.profiles[":id"].$patch).toHaveBeenCalledTimes(1));
    expect(fake.offer.profiles[":id"].$patch).toHaveBeenCalledWith({
      param: { id: profile().id },
      json: { pains: ["slow deploys", "outages"], basedOn: STAMP },
    });
    expect(await screen.findByText("Saved")).toBeTruthy();
    expect(screen.queryByText("Unsaved changes")?.textContent).toBeUndefined();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
  });

  test("Discard drops the edits of an expanded profile", async () => {
    renderWithClient(<ProfilesSection />, fakeClient({ profiles: [profile()] }));
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Scaling SaaS" }));
    await user.type(screen.getByLabelText("Pains"), "outages");
    await user.click(screen.getByRole("button", { name: "Discard" }));

    expect((screen.getByLabelText("Pains") as HTMLTextAreaElement).value).toBe("");
  });

  test("each profile shows its last change", async () => {
    renderWithClient(<ProfilesSection />, fakeClient({ profiles: [profile()] }));

    const row = within((await screen.findByText("Scaling SaaS")).closest("li") as HTMLElement);
    expect(row.getByText(/^Last changed .+ by Biff Loman via claude-desktop$/)).toBeTruthy();
    expect(row.getByText("Ops audit")).toBeTruthy();
  });

  test("a live update to an opened, unedited profile shows in its form and saves without a conflict", async () => {
    const fake = fakeClient({ profiles: [profile()] });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderWithClient(<ProfilesSection />, fake, queryClient);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Scaling SaaS" }));
    const NEWER = "2026-12-03T10:00:00.000Z";
    act(() => {
      queryClient.setQueryData(
        ["profiles"],
        [profile({ pains: ["churn"], updatedAt: NEWER, updatedBy: BIFF })],
      );
    });
    await waitFor(() =>
      expect((screen.getByLabelText("Pains") as HTMLTextAreaElement).value).toBe("churn"),
    );
    await user.type(screen.getByLabelText("Triggers"), "new CTO");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(fake.offer.profiles[":id"].$patch).toHaveBeenCalledTimes(1));
    expect(fake.offer.profiles[":id"].$patch).toHaveBeenCalledWith({
      param: { id: profile().id },
      json: { triggers: ["new CTO"], basedOn: NEWER },
    });
  });

  test("edits survive collapsing and re-expanding a profile", async () => {
    renderWithClient(<ProfilesSection />, fakeClient({ profiles: [profile()] }));
    const user = userEvent.setup();

    const toggle = await screen.findByRole("button", { name: "Scaling SaaS" });
    await user.click(toggle);
    await user.type(screen.getByLabelText("Pains"), "outages");
    await user.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText("Unsaved changes")).toBeTruthy();
    await user.click(toggle);

    expect((screen.getByLabelText("Pains") as HTMLTextAreaElement).value).toBe("outages");
  });

  test("Discard after a save returns to the saved values", async () => {
    renderWithClient(<ProfilesSection />, fakeClient({ profiles: [profile()] }));
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Scaling SaaS" }));
    await user.type(screen.getByLabelText("Pains"), "outages");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Saved");
    await user.type(screen.getByLabelText("Pains"), " again");
    await user.click(screen.getByRole("button", { name: "Discard" }));

    expect((screen.getByLabelText("Pains") as HTMLTextAreaElement).value).toBe("outages");
    expect(screen.queryByText("Unsaved changes")?.textContent).toBeUndefined();
  });

  test("a changed_since reply on a profile names who changed it", async () => {
    const fake = fakeClient({
      profiles: [profile()],
      patch: reply(409, {
        error: "changed_since",
        by: BIFF,
        at: "2026-12-02T08:00:00.000Z",
        via: "claude-desktop",
      }),
    });
    renderWithClient(<ProfilesSection />, fake);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Scaling SaaS" }));
    await user.type(await screen.findByLabelText("Pains"), "outages");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(
      await screen.findByText(/^Changed by Biff Loman at .+ via claude-desktop$/),
    ).toBeTruthy();
    expect(fake.offer.profiles[":id"].$patch).toHaveBeenCalledWith({
      param: { id: profile().id },
      json: { pains: ["outages"], basedOn: STAMP },
    });
    await user.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Reload" })?.textContent).toBeUndefined(),
    );
    expect((screen.getByLabelText("Pains") as HTMLTextAreaElement).value).toBe("outages");
    expect(document.activeElement).toBe(screen.getByLabelText("Name"));
  });
});

describe("services", () => {
  test("a service row lists its linked profiles", async () => {
    const fake = {
      services: {
        $get: mock(async () =>
          reply(200, [service({ profiles: [{ id: "p1", name: "Scaling SaaS" }] })]),
        ),
      },
    };
    renderWithClient(<ServicesSection />, fake);

    const row = within((await screen.findByText("Ops audit")).closest("li") as HTMLElement);
    expect(row.getByText("For Scaling SaaS")).toBeTruthy();
  });

  test("an unactivated service is marked as such", async () => {
    const fake = { services: { $get: mock(async () => reply(200, [service()])) } };
    renderWithClient(<ServicesSection />, fake);

    const row = within((await screen.findByText("Ops audit")).closest("li") as HTMLElement);
    expect(row.getByText("Unactivated service")).toBeTruthy();
    expect(row.queryByText("Draft")).toBeNull();
  });
});
