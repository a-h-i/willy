import { describe, expect, mock, test } from "bun:test";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { RankingSettings } from "../src/routes/ranking-settings";
import { renderWithClient, reply } from "./helpers";

const SOURCE_ID = "6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8a11";

const RANKING = {
  regions: { europe: 1, us_canada: 0.8, remote: 0.9, other: 1, unknown: 1 },
  teamSize: { "1-10": 1, "11-50": 1, "51-200": 1, "201+": 1, unknown: 1 },
  qualifyCutoff: 50,
};

function fakeClient() {
  return {
    settings: {
      ranking: {
        $get: mock(async () => reply(200, RANKING)),
        $put: mock(async () => reply(200, RANKING)),
      },
      llm: {
        $get: mock(async () => reply(200, { qualify: { provider: "ollama", model: "qwen3:32b" } })),
        $put: mock(async () => reply(200, {})),
      },
    },
    sources: {
      $get: mock(async () =>
        reply(200, [{ id: SOURCE_ID, name: "YC directory", kind: "yc", weight: 0.7 }]),
      ),
      ":id": { $put: mock(async () => reply(200, {})) },
    },
    signals: { "flag-counts": { $get: mock(async () => reply(200, { tech: 2, hiring: 1 })) } },
  };
}

describe("ranking settings", () => {
  test("region weight saves", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSettings />, fake);
    const user = userEvent.setup();

    const input = await screen.findByLabelText("Region weight us_canada");
    await waitFor(() => expect((input as HTMLInputElement).value).toBe("0.8"));
    await user.clear(input);
    await user.type(input, "0.5");
    await user.click(screen.getByRole("button", { name: "Save ranking" }));

    await waitFor(() => expect(fake.settings.ranking.$put).toHaveBeenCalledTimes(1));
    expect(fake.settings.ranking.$put).toHaveBeenCalledWith({
      json: { ...RANKING, regions: { ...RANKING.regions, us_canada: 0.5 } },
    });
  });

  test("a weight above 1 is rejected before saving", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSettings />, fake);
    const user = userEvent.setup();

    const input = await screen.findByLabelText("Team size weight 11-50");
    await waitFor(() => expect((input as HTMLInputElement).value).toBe("1"));
    await user.clear(input);
    await user.type(input, "2");
    await user.click(screen.getByRole("button", { name: "Save ranking" }));

    expect(await screen.findByText(/teamSize/, { selector: ".field-error" })).toBeTruthy();
    expect(fake.settings.ranking.$put).not.toHaveBeenCalled();
  });

  test("source weight saves", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSettings />, fake);
    const user = userEvent.setup();

    const input = await screen.findByLabelText("Weight YC directory");
    await waitFor(() => expect((input as HTMLInputElement).value).toBe("0.7"));
    await user.clear(input);
    await user.type(input, "0.3");
    await user.click(screen.getByRole("button", { name: "Save weight YC directory" }));

    await waitFor(() => expect(fake.sources[":id"].$put).toHaveBeenCalledTimes(1));
    expect(fake.sources[":id"].$put).toHaveBeenCalledWith({
      param: { id: SOURCE_ID },
      json: { weight: 0.3 },
    });
  });

  test("LLM model saves and an invalid_model error is shown", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSettings />, fake);
    const user = userEvent.setup();

    const input = await screen.findByLabelText("Model");
    await waitFor(() => expect((input as HTMLInputElement).value).toBe("qwen3:32b"));
    await user.clear(input);
    await user.type(input, "llama3.3:70b");
    await user.click(screen.getByRole("button", { name: "Save model" }));
    await waitFor(() => expect(fake.settings.llm.$put).toHaveBeenCalledTimes(1));
    expect(fake.settings.llm.$put).toHaveBeenCalledWith({
      json: { qualify: { provider: "ollama", model: "llama3.3:70b" } },
    });

    fake.settings.llm.$put = mock(async () => reply(400, { error: "invalid_model" }));
    await user.clear(input);
    await user.type(input, "not a model");
    await user.click(screen.getByRole("button", { name: "Save model" }));

    expect(await screen.findByText(/not a valid model/i)).toBeTruthy();
  });

  test("flag counts show per signal type", async () => {
    renderWithClient(<RankingSettings />, fakeClient());

    expect(await screen.findByText("tech: 2")).toBeTruthy();
    expect(screen.getByText("hiring: 1")).toBeTruthy();
  });
});
