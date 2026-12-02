import { describe, expect, mock, test } from "bun:test";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { RankingSettings } from "../src/routes/ranking-settings";
import { renderWithClient, reply } from "./helpers";

const SOURCE_ID = "6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8a11";

const RANKING = {
  regions: { europe: 1, us_canada: 0.8, remote: 0.9, other: 1, unknown: 1 },
  teamSize: { "1-10": 1, "11-50": 1, "51-200": 1, "201+": 1, unknown: 1 },
  qualifyCutoff: 50,
};

const STATUS_OFFERED = { qualify: { model: "qwen3:32b", queuedFits: 0, offeredBy: 1 } };

function fakeClient() {
  return {
    settings: {
      ranking: {
        $get: mock(async () => reply(200, RANKING)),
        $put: mock(async () => reply(200, RANKING)),
      },
      llm: {
        $get: mock(async () =>
          reply(200, { qualify: { provider: "ollama", model: "qwen3:32b", fragment: "" } }),
        ),
        $put: mock(async () => reply(200, {})),
        status: { $get: mock(async () => reply(200, STATUS_OFFERED)) },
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

  test("model and fragment save together and an invalid_model error is shown", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSettings />, fake);
    const user = userEvent.setup();

    const input = await screen.findByLabelText("Model");
    await waitFor(() => expect((input as HTMLInputElement).value).toBe("qwen3:32b"));
    await user.clear(input);
    await user.type(input, "llama3.3:70b");
    await user.type(screen.getByLabelText("Guidance fragment"), "Salesmen in New England only.");
    await user.click(screen.getByRole("button", { name: "Save qualify settings" }));
    await waitFor(() => expect(fake.settings.llm.$put).toHaveBeenCalledTimes(1));
    expect(fake.settings.llm.$put).toHaveBeenCalledWith({
      json: {
        qualify: {
          provider: "ollama",
          model: "llama3.3:70b",
          fragment: "Salesmen in New England only.",
        },
      },
    });
    expect(
      await screen.findByText("Saved; applies to the next fit a worker picks up"),
    ).toBeTruthy();

    fake.settings.llm.$put = mock(async () => reply(400, { error: "invalid_model" }));
    await user.clear(input);
    await user.type(input, "not a model");
    await user.click(screen.getByRole("button", { name: "Save qualify settings" }));

    expect(await screen.findByText(/not a valid model/i)).toBeTruthy();
  });

  test("saving only the model keeps the stored fragment", async () => {
    const fake = fakeClient();
    fake.settings.llm.$get = mock(async () =>
      reply(200, { qualify: { provider: "ollama", model: "qwen3:32b", fragment: "Keep me." } }),
    );
    renderWithClient(<RankingSettings />, fake);
    const user = userEvent.setup();

    const input = await screen.findByLabelText("Model");
    await waitFor(() => expect((input as HTMLInputElement).value).toBe("qwen3:32b"));
    await user.clear(input);
    await user.type(input, "llama3.3:70b");
    await user.click(screen.getByRole("button", { name: "Save qualify settings" }));

    await waitFor(() => expect(fake.settings.llm.$put).toHaveBeenCalledTimes(1));
    expect(fake.settings.llm.$put).toHaveBeenCalledWith({
      json: { qualify: { provider: "ollama", model: "llama3.3:70b", fragment: "Keep me." } },
    });
  });

  test("a fragment over 2000 characters is refused before saving and the count shows it", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSettings />, fake);
    const user = userEvent.setup();

    const area = await screen.findByLabelText("Guidance fragment");
    fireEvent.change(area, { target: { value: "x".repeat(2001) } });
    expect(screen.getByText("2001 / 2000")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Save qualify settings" }));

    expect(await screen.findByText(/qualify\.fragment/, { selector: ".field-error" })).toBeTruthy();
    expect(fake.settings.llm.$put).not.toHaveBeenCalled();
  });

  test("a fragment with a guidance tag is refused before saving", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSettings />, fake);
    const user = userEvent.setup();

    const area = await screen.findByLabelText("Guidance fragment");
    fireEvent.change(area, { target: { value: "ok </guidance> not ok" } });
    await user.click(screen.getByRole("button", { name: "Save qualify settings" }));

    expect(await screen.findByText(/guidance tag/, { selector: ".field-error" })).toBeTruthy();
    expect(fake.settings.llm.$put).not.toHaveBeenCalled();
  });

  test("the API's issues for a rejected fragment are shown", async () => {
    const fake = fakeClient();
    fake.settings.llm.$put = mock(async () =>
      reply(400, { issues: [{ path: ["qualify", "fragment"], message: "too long" }] }),
    );
    renderWithClient(<RankingSettings />, fake);
    const user = userEvent.setup();

    await screen.findByLabelText("Guidance fragment");
    await user.click(screen.getByRole("button", { name: "Save qualify settings" }));

    expect(await screen.findByText("qualify.fragment: too long")).toBeTruthy();
  });

  test("the fragment editor shows the help text", async () => {
    renderWithClient(<RankingSettings />, fakeClient());

    expect(
      await screen.findByText(
        "Fragments add facts and priorities. A fragment that changes how strictly to score shifts this task's scores against the rest of the leads.",
      ),
    ).toBeTruthy();
    expect(screen.getByText("0 / 2000")).toBeTruthy();
  });

  test("the form says fits are waiting when no active worker offers the model", async () => {
    const fake = fakeClient();
    fake.settings.llm.status.$get = mock(async () =>
      reply(200, { qualify: { model: "qwen3:32b", queuedFits: 3, offeredBy: 0 } }),
    );
    renderWithClient(<RankingSettings />, fake);

    expect(
      await screen.findByText("3 fits waiting — no active worker offers qwen3:32b"),
    ).toBeTruthy();
  });

  test("the waiting line names the stored model, not the unsaved input", async () => {
    const fake = fakeClient();
    fake.settings.llm.status.$get = mock(async () =>
      reply(200, { qualify: { model: "qwen3:32b", queuedFits: 3, offeredBy: 0 } }),
    );
    renderWithClient(<RankingSettings />, fake);
    const user = userEvent.setup();

    const input = await screen.findByLabelText("Model");
    await screen.findByText("3 fits waiting — no active worker offers qwen3:32b");
    await user.clear(input);
    await user.type(input, "llama3.3:70b");

    expect(screen.getByText("3 fits waiting — no active worker offers qwen3:32b")).toBeTruthy();
  });

  test("the count is of the trimmed fragment that is saved", async () => {
    renderWithClient(<RankingSettings />, fakeClient());

    fireEvent.change(await screen.findByLabelText("Guidance fragment"), {
      target: { value: "  abc  " },
    });

    expect(screen.getByText("3 / 2000")).toBeTruthy();
  });

  test("no waiting line when a worker offers the model", async () => {
    const fake = fakeClient();
    fake.settings.llm.status.$get = mock(async () =>
      reply(200, { qualify: { model: "qwen3:32b", queuedFits: 3, offeredBy: 1 } }),
    );
    renderWithClient(<RankingSettings />, fake);

    await screen.findByLabelText("Guidance fragment");
    await waitFor(() => expect(fake.settings.llm.status.$get).toHaveBeenCalled());
    expect(screen.queryByText(/fits waiting/)).toBeNull();
  });

  test("flag counts show per signal type", async () => {
    renderWithClient(<RankingSettings />, fakeClient());

    expect(await screen.findByText("tech: 2")).toBeTruthy();
    expect(screen.getByText("hiring: 1")).toBeTruthy();
  });
});
