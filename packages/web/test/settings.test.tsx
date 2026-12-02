import { describe, expect, mock, test } from "bun:test";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SettingsScreen } from "../src/routes/settings";
import { renderWithClient, reply } from "./helpers";

const RANKING = {
  regions: { europe: 1, us_canada: 1, remote: 1, other: 1, unknown: 1 },
  teamSize: { "1-10": 1, "11-50": 1, "51-200": 1, "201+": 1, unknown: 1 },
  qualifyCutoff: 50,
};

function fakeClient() {
  return {
    sources: {
      $get: mock(async () => reply(200, [])),
      ":id": { $put: mock(async () => reply(200, {})) },
    },
    services: { $get: mock(async () => reply(200, [])) },
    settings: {
      blocklist: { $get: mock(async () => reply(200, { domains: [] })) },
      ranking: { $get: mock(async () => reply(200, RANKING)) },
      llm: {
        $get: mock(async () =>
          reply(200, { qualify: { provider: "ollama", model: "qwen3:32b", fragment: "" } }),
        ),
        status: {
          $get: mock(async () =>
            reply(200, { qualify: { model: "qwen3:32b", queuedFits: 0, offeredBy: 1 } }),
          ),
        },
      },
      leads: {
        $get: mock(async () => reply(200, { probablyColdDays: 21 })),
        $put: mock(async () => reply(200, { probablyColdDays: 30 })),
      },
    },
    signals: { "flag-counts": { $get: mock(async () => reply(200, {})) } },
  };
}

describe("settings", () => {
  test("settings shows three tabs and switches between them", async () => {
    renderWithClient(<SettingsScreen />, fakeClient());
    const user = userEvent.setup();

    const tabs = screen.getAllByRole("tab").map((t) => t.textContent);
    expect(tabs).toEqual(["Sources", "Services and rules", "Ranking and LLM"]);
    expect(screen.getByRole("tab", { name: "Sources" }).getAttribute("aria-selected")).toBe("true");
    expect(await screen.findByRole("heading", { name: "Sources" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Ranking" })).toBeNull();

    await user.click(screen.getByRole("tab", { name: "Services and rules" }));
    expect(await screen.findByRole("heading", { name: "Services" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Sources" })).toBeNull();

    await user.click(screen.getByRole("tab", { name: "Ranking and LLM" }));
    expect(await screen.findByRole("heading", { name: "Ranking" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Services" })).toBeNull();
  });

  test("the probably-cold field shows the saved days, saves a new value, and refuses 0 without calling the API", async () => {
    const fake = fakeClient();
    renderWithClient(<SettingsScreen />, fake);
    const user = userEvent.setup();
    await user.click(screen.getByRole("tab", { name: "Ranking and LLM" }));

    const days = (await screen.findByLabelText(
      "Flag as probably cold after (days)",
    )) as HTMLInputElement;
    await waitFor(() => expect(days.value).toBe("21"));
    const save = screen.getByRole("button", { name: "Save probably cold" });

    await user.clear(days);
    await user.type(days, "0");
    await user.click(save);
    expect(await screen.findByText(/probablyColdDays/)).toBeTruthy();
    expect(fake.settings.leads.$put).not.toHaveBeenCalled();

    await user.clear(days);
    await user.type(days, "30");
    await user.click(save);
    await waitFor(() => expect(fake.settings.leads.$put).toHaveBeenCalledTimes(1));
    expect(fake.settings.leads.$put).toHaveBeenCalledWith({ json: { probablyColdDays: 30 } });
    expect(await screen.findByText("Saved")).toBeTruthy();
    expect(screen.queryByText(/probablyColdDays/)).toBeNull();
  });
});
