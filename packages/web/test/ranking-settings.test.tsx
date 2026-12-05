import { describe, expect, mock, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { routeTree } from "../src/router";
import { RankingSection } from "../src/settings/ranking/ranking-section";
import { renderWithClient, reply, signedIn } from "./helpers";

const RANKING = {
  regions: { europe: 1, us_canada: 0.8, remote: 0.9, other: 1, unknown: 1 },
  teamSize: { "1-10": 1, "11-50": 1, "51-200": 1, "201+": 1, unknown: 1 },
  qualifyCutoff: 50,
};

const LLM = {
  fit: { provider: "ollama", model: "qwen3:32b", fragment: "" },
  facts: { provider: "ollama", model: "qwen3:32b" },
  factsRemote: null,
};

const MODELS = [
  { provider: "ollama", model: "qwen3:32b" },
  { provider: "gemini", model: "gemini-3.5-flash-lite" },
  { provider: "deepseek", model: "deepseek-flash", search: true },
];

const LEADS = { probablyColdDays: 14, postSearch: false, postRetentionDays: 365 };

const STATUS_OFFERED = { fit: { model: "qwen3:32b", queuedFits: 0, offeredBy: 1 } };

function fakeClient() {
  return {
    settings: {
      leads: {
        $get: mock(async () => reply(200, LEADS)),
        $put: mock(async () => reply(200, LEADS)),
      },
      ranking: {
        $get: mock(async () => reply(200, RANKING)),
        $put: mock(async () => reply(200, RANKING)),
      },
      llm: {
        $get: mock(async () => reply(200, LLM)),
        $put: mock(async () => reply(200, LLM)),
        status: { $get: mock(async () => reply(200, STATUS_OFFERED)) },
        models: { $get: mock(async () => reply(200, MODELS)) },
      },
    },
    signals: { "flag-counts": { $get: mock(async () => reply(200, { tech: 2, hiring: 1 })) } },
  };
}

const described = (el: HTMLElement) =>
  (el.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .map((id) => document.getElementById(id)?.textContent)
    .join(" ");

describe("ranking settings", () => {
  test("region weight saves", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSection />, fake);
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

  test("an unsaved ranking edit reports itself and clears once saved", async () => {
    const onUnsavedChange = mock((_: boolean) => {});
    renderWithClient(<RankingSection onUnsavedChange={onUnsavedChange} />, fakeClient());
    const user = userEvent.setup();

    const input = await screen.findByLabelText("Qualify cutoff");
    await waitFor(() => expect((input as HTMLInputElement).value).toBe("50"));
    await user.type(input, "5");
    await waitFor(() => expect(onUnsavedChange).toHaveBeenLastCalledWith(true));
    await user.clear(input);
    await user.type(input, "60");
    await user.click(screen.getByRole("button", { name: "Save ranking" }));
    await waitFor(() => expect(onUnsavedChange).toHaveBeenLastCalledWith(false));
  });

  test("switching Settings tabs with an unsaved ranking edit asks first", async () => {
    const router = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: ["/settings?section=ranking"] }),
    });
    renderWithClient(<RouterProvider router={router} />, signedIn(fakeClient()));
    const user = userEvent.setup();

    const input = await screen.findByLabelText("Qualify cutoff");
    await waitFor(() => expect((input as HTMLInputElement).value).toBe("50"));
    await user.type(input, "5");
    await user.click(screen.getByRole("tab", { name: "Industries" }));

    const dialog = await screen.findByRole("dialog", { name: "Leave without saving?" });
    await user.click(within(dialog).getByRole("button", { name: "Stay" }));
    expect((screen.getByLabelText("Qualify cutoff") as HTMLInputElement).value).toBe("505");
  });

  test("a weight above 1 is rejected before saving", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    const input = await screen.findByLabelText("Team size weight 11-50");
    await waitFor(() => expect((input as HTMLInputElement).value).toBe("1"));
    await user.clear(input);
    await user.type(input, "2");
    await user.click(screen.getByRole("button", { name: "Save ranking" }));

    await waitFor(() => expect(input.getAttribute("aria-invalid")).toBe("true"));
    expect(document.activeElement).toBe(input);
    expect(described(input)).toContain("Use a number from 0 to 1");
    expect(fake.settings.ranking.$put).not.toHaveBeenCalled();
  });

  test("an emptied cutoff asks for a number, in plain words", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    const input = await screen.findByLabelText(/cutoff/i);
    await waitFor(() => expect((input as HTMLInputElement).value).not.toBe(""));
    await user.clear(input);
    await user.click(screen.getByRole("button", { name: "Save ranking" }));

    await waitFor(() => expect(input.getAttribute("aria-invalid")).toBe("true"));
    expect(described(input)).toContain("Use a whole number from 0 to 100");
    expect(fake.settings.ranking.$put).not.toHaveBeenCalled();
  });

  test("the tab no longer has source weights", async () => {
    renderWithClient(<RankingSection />, fakeClient());

    await screen.findByLabelText("Qualify cutoff");
    await waitFor(() => expect(screen.queryByText("Source weights")?.textContent).toBeUndefined());
    expect(screen.queryByLabelText("Weight YC directory")).toBeNull();
  });

  const formOf = (name: string) => within(screen.getByRole("form", { name }));
  const modelSelect = (name: string, label: string) =>
    formOf(name).getByLabelText(label) as HTMLSelectElement;
  const optionTexts = (select: HTMLSelectElement) =>
    Array.from(select.options).map((o) => o.textContent);
  const selectedText = (select: HTMLSelectElement) => select.selectedOptions[0]?.textContent;
  const formReady = async (name: string, label: string, option?: string) => {
    await screen.findByRole("form", { name });
    await waitFor(() =>
      expect(optionTexts(modelSelect(name, label))).toContain(option ?? "qwen3:32b · Ollama"),
    );
  };
  const pick = async (
    user: ReturnType<typeof userEvent.setup>,
    name: string,
    label: string,
    option: string,
  ) => {
    await formReady(name, label, option);
    await user.selectOptions(modelSelect(name, label), option);
  };

  test("the fit setting is shown as Fit model, with its saved model selected", async () => {
    renderWithClient(<RankingSection />, fakeClient());

    expect(await screen.findByRole("heading", { name: "Fit model" })).toBeTruthy();
    await formReady("Fit model setting", "Fit model");
    expect(selectedText(modelSelect("Fit model setting", "Fit model"))).toBe("qwen3:32b · Ollama");
    expect(screen.getByRole("button", { name: "Save fit model" })).toBeTruthy();
    expect(screen.queryByText("Qualify LLM task")?.textContent).toBeUndefined();
  });

  test("each model select lists every offered model as model · Provider, with no provider select", async () => {
    renderWithClient(<RankingSection />, fakeClient());

    await formReady("Fit model setting", "Fit model");
    expect(optionTexts(modelSelect("Fit model setting", "Fit model"))).toEqual([
      "qwen3:32b · Ollama",
      "gemini-3.5-flash-lite · Gemini",
      "deepseek-flash · DeepSeek",
    ]);
    expect(screen.queryByLabelText("Provider")).toBeNull();
    expect(screen.queryByText("Other model…")).toBeNull();
  });

  test("Anthropic and DeepSeek models are labelled model · Anthropic and model · DeepSeek", async () => {
    const fake = fakeClient();
    fake.settings.llm.models.$get = mock(async () =>
      reply(200, [
        ...MODELS,
        { provider: "anthropic", model: "claude-sonnet-5-5", search: true },
        { provider: "deepseek", model: "deepseek-chat", search: false },
      ]),
    );
    renderWithClient(<RankingSection />, fake);

    await formReady("Fit model setting", "Fit model", "claude-sonnet-5-5 · Anthropic");
    const options = optionTexts(modelSelect("Fit model setting", "Fit model"));
    expect(options).toContain("claude-sonnet-5-5 · Anthropic");
    expect(options).toContain("deepseek-chat · DeepSeek");
  });

  test("choosing a Gemini model saves its provider with it", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await pick(user, "Fit model setting", "Fit model", "gemini-3.5-flash-lite · Gemini");
    await user.click(screen.getByRole("button", { name: "Save fit model" }));

    await waitFor(() => expect(fake.settings.llm.$put).toHaveBeenCalledTimes(1));
    expect(fake.settings.llm.$put).toHaveBeenCalledWith({
      json: { fit: { provider: "gemini", model: "gemini-3.5-flash-lite", fragment: "" } },
    });
  });

  test("model and fragment save together and an invalid_model error is shown", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await pick(user, "Fit model setting", "Fit model", "deepseek-flash · DeepSeek");
    await user.type(screen.getByLabelText("Guidance fragment"), "Salesmen in New England only.");
    await user.click(screen.getByRole("button", { name: "Save fit model" }));
    await waitFor(() => expect(fake.settings.llm.$put).toHaveBeenCalledTimes(1));
    expect(fake.settings.llm.$put).toHaveBeenCalledWith({
      json: {
        fit: {
          provider: "deepseek",
          model: "deepseek-flash",
          fragment: "Salesmen in New England only.",
        },
      },
    });
    expect(
      await screen.findByText("Saved; applies to the next fit a worker picks up"),
    ).toBeTruthy();

    fake.settings.llm.$put = mock(async () => reply(400, { error: "invalid_model" }));
    await user.selectOptions(modelSelect("Fit model setting", "Fit model"), "qwen3:32b · Ollama");
    await user.click(screen.getByRole("button", { name: "Save fit model" }));

    expect(await screen.findByText(/not a valid model/i)).toBeTruthy();
    expect(modelSelect("Fit model setting", "Fit model").getAttribute("aria-invalid")).toBe("true");
  });

  test("saving only the model keeps the stored fragment", async () => {
    const fake = fakeClient();
    fake.settings.llm.$get = mock(async () =>
      reply(200, {
        ...LLM,
        fit: { provider: "ollama", model: "qwen3:32b", fragment: "Keep me." },
      }),
    );
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await pick(user, "Fit model setting", "Fit model", "deepseek-flash · DeepSeek");
    await user.click(screen.getByRole("button", { name: "Save fit model" }));

    await waitFor(() => expect(fake.settings.llm.$put).toHaveBeenCalledTimes(1));
    expect(fake.settings.llm.$put).toHaveBeenCalledWith({
      json: { fit: { provider: "deepseek", model: "deepseek-flash", fragment: "Keep me." } },
    });
  });

  test("the facts model saves without sending the fit fields", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await pick(user, "Facts model setting", "Facts model", "deepseek-flash · DeepSeek");
    await user.click(screen.getByRole("button", { name: "Save facts model" }));

    await waitFor(() => expect(fake.settings.llm.$put).toHaveBeenCalledTimes(1));
    expect(fake.settings.llm.$put).toHaveBeenCalledWith({
      json: { facts: { provider: "deepseek", model: "deepseek-flash" } },
    });
    expect(await screen.findByText("Saved; queued facts steps move to it")).toBeTruthy();

    fake.settings.llm.$put = mock(async () => reply(400, { error: "invalid_model" }));
    await user.selectOptions(
      modelSelect("Facts model setting", "Facts model"),
      "qwen3:32b · Ollama",
    );
    await user.click(screen.getByRole("button", { name: "Save facts model" }));
    expect(await screen.findByText(/not a valid model/i)).toBeTruthy();
    expect(modelSelect("Facts model setting", "Facts model").getAttribute("aria-invalid")).toBe(
      "true",
    );
    expect(modelSelect("Fit model setting", "Fit model").getAttribute("aria-invalid")).not.toBe(
      "true",
    );
  });

  test("one name offered by two providers shows twice and saves the provider picked", async () => {
    const fake = fakeClient();
    fake.settings.llm.models.$get = mock(async () =>
      reply(200, [
        { provider: "ollama", model: "m" },
        { provider: "openai", model: "m" },
      ]),
    );
    fake.settings.llm.$get = mock(async () =>
      reply(200, { ...LLM, facts: { provider: "ollama", model: "m" } }),
    );
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await formReady("Facts model setting", "Facts model", "m · OpenAI-compatible");
    expect(optionTexts(modelSelect("Facts model setting", "Facts model"))).toEqual([
      "m · Ollama",
      "m · OpenAI-compatible",
    ]);
    await user.selectOptions(
      modelSelect("Facts model setting", "Facts model"),
      "m · OpenAI-compatible",
    );
    await user.click(screen.getByRole("button", { name: "Save facts model" }));

    await waitFor(() => expect(fake.settings.llm.$put).toHaveBeenCalledTimes(1));
    expect(fake.settings.llm.$put).toHaveBeenCalledWith({
      json: { facts: { provider: "openai", model: "m" } },
    });
  });

  test("a saved model no worker offers stays selected, marked not offered right now", async () => {
    const fake = fakeClient();
    fake.settings.llm.$get = mock(async () =>
      reply(200, { ...LLM, fit: { provider: "ollama", model: "old:7b", fragment: "" } }),
    );
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await formReady("Fit model setting", "Fit model", "old:7b · Ollama — not offered right now");
    expect(selectedText(modelSelect("Fit model setting", "Fit model"))).toBe(
      "old:7b · Ollama — not offered right now",
    );
    await user.click(screen.getByRole("button", { name: "Save fit model" }));

    await waitFor(() => expect(fake.settings.llm.$put).toHaveBeenCalledTimes(1));
    expect(fake.settings.llm.$put).toHaveBeenCalledWith({
      json: { fit: { provider: "ollama", model: "old:7b", fragment: "" } },
    });
  });

  test("a stored Ollama name is matched the way workers announce it, not flagged as not offered", async () => {
    const fake = fakeClient();
    fake.settings.llm.models.$get = mock(async () =>
      reply(200, [{ provider: "ollama", model: "llama3:latest" }]),
    );
    fake.settings.llm.$get = mock(async () =>
      reply(200, { ...LLM, fit: { provider: "ollama", model: "Llama3", fragment: "" } }),
    );
    renderWithClient(<RankingSection />, fake);

    await formReady("Fit model setting", "Fit model", "llama3:latest · Ollama");
    const select = modelSelect("Fit model setting", "Fit model");
    expect(optionTexts(select)).toEqual(["llama3:latest · Ollama"]);
    expect(selectedText(select)).toBe("llama3:latest · Ollama");
  });

  test("an invalid_model refusal of the remote facts model shows on its field", async () => {
    const fake = fakeClient();
    fake.settings.llm.$get = mock(async () =>
      reply(200, { ...LLM, factsRemote: { provider: "gemini", model: "gemini-3.5-flash-lite" } }),
    );
    fake.settings.llm.$put = mock(async () => reply(400, { error: "invalid_model" }));
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await formReady("Remote facts model setting", "Remote facts model");
    await user.click(screen.getByRole("button", { name: "Save remote facts model" }));

    expect(await screen.findByText(/not a valid model/i)).toBeTruthy();
    expect(
      modelSelect("Remote facts model setting", "Remote facts model").getAttribute("aria-invalid"),
    ).toBe("true");
  });

  test("fit and facts have no None; remote facts and research start with None", async () => {
    renderWithClient(<RankingSection />, fakeClient());

    await formReady("Fit model setting", "Fit model");
    await formReady("Facts model setting", "Facts model");
    await formReady("Remote facts model setting", "Remote facts model");
    await formReady("Research model setting", "Research model", "deepseek-flash · DeepSeek");
    expect(optionTexts(modelSelect("Fit model setting", "Fit model"))).not.toContain("None");
    expect(optionTexts(modelSelect("Facts model setting", "Facts model"))).not.toContain("None");
    const remote = modelSelect("Remote facts model setting", "Remote facts model");
    expect(optionTexts(remote)[0]).toBe("None");
    expect(selectedText(remote)).toBe("None");
    const research = modelSelect("Research model setting", "Research model");
    expect(optionTexts(research)[0]).toBe("None");
    expect(selectedText(research)).toBe("None");
  });

  test("a remote facts model picked from the list saves, and None saves factsRemote null", async () => {
    const fake = fakeClient();
    const remote = { provider: "gemini", model: "gemini-3.5-flash-lite" };
    fake.settings.llm.$get = mock(async () => reply(200, { ...LLM, factsRemote: remote }));
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await formReady("Remote facts model setting", "Remote facts model");
    await waitFor(() =>
      expect(selectedText(modelSelect("Remote facts model setting", "Remote facts model"))).toBe(
        "gemini-3.5-flash-lite · Gemini",
      ),
    );
    await user.selectOptions(
      modelSelect("Remote facts model setting", "Remote facts model"),
      "None",
    );
    await user.click(screen.getByRole("button", { name: "Save remote facts model" }));

    await waitFor(() => expect(fake.settings.llm.$put).toHaveBeenCalledTimes(1));
    expect(fake.settings.llm.$put).toHaveBeenCalledWith({ json: { factsRemote: null } });
    expect(await screen.findByText("Saved; queued remote facts steps end")).toBeTruthy();

    await user.selectOptions(
      modelSelect("Remote facts model setting", "Remote facts model"),
      "deepseek-flash · DeepSeek",
    );
    await user.click(screen.getByRole("button", { name: "Save remote facts model" }));
    await waitFor(() => expect(fake.settings.llm.$put).toHaveBeenCalledTimes(2));
    expect(fake.settings.llm.$put).toHaveBeenLastCalledWith({
      json: { factsRemote: { provider: "deepseek", model: "deepseek-flash" } },
    });
    expect(
      await screen.findByText(
        "Saved; queued remote facts steps move to it, or end when no worker offered it within the last day",
      ),
    ).toBeTruthy();
  });

  test("None on research saves research null and says research is off", async () => {
    const fake = fakeClient();
    fake.settings.llm.$get = mock(async () =>
      reply(200, { ...LLM, research: { provider: "deepseek", model: "deepseek-flash" } }),
    );
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await formReady("Research model setting", "Research model", "deepseek-flash · DeepSeek");
    await user.selectOptions(modelSelect("Research model setting", "Research model"), "None");
    await user.click(screen.getByRole("button", { name: "Save research model" }));

    await waitFor(() => expect(fake.settings.llm.$put).toHaveBeenCalledTimes(1));
    expect(fake.settings.llm.$put).toHaveBeenCalledWith({ json: { research: null } });
    expect(await screen.findByText("Saved; research is off")).toBeTruthy();
    expect(screen.getByText(/None turns research off/)).toBeTruthy();
  });

  test("the research list holds only models offered with search", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await formReady("Research model setting", "Research model", "deepseek-flash · DeepSeek");
    expect(optionTexts(modelSelect("Research model setting", "Research model"))).toEqual([
      "None",
      "deepseek-flash · DeepSeek",
    ]);
    await user.selectOptions(
      modelSelect("Research model setting", "Research model"),
      "deepseek-flash · DeepSeek",
    );
    await user.click(screen.getByRole("button", { name: "Save research model" }));

    await waitFor(() => expect(fake.settings.llm.$put).toHaveBeenCalledTimes(1));
    expect(fake.settings.llm.$put).toHaveBeenCalledWith({
      json: { research: { provider: "deepseek", model: "deepseek-flash" } },
    });
  });

  const RESEARCH_SAVED = { provider: "deepseek", model: "deepseek-flash" };
  const withResearch = (fake: ReturnType<typeof fakeClient>, extra = {}) => {
    fake.settings.llm.$get = mock(async () =>
      reply(200, { ...LLM, research: RESEARCH_SAVED, ...extra }),
    );
  };

  test("the traits model shows Same as research when unset and lists every offered model, not only searching ones", async () => {
    const fake = fakeClient();
    withResearch(fake);
    renderWithClient(<RankingSection />, fake);

    await formReady("Traits model setting", "Traits model");
    const traits = modelSelect("Traits model setting", "Traits model");
    expect(optionTexts(traits)).toEqual([
      "Same as research",
      "qwen3:32b · Ollama",
      "gemini-3.5-flash-lite · Gemini",
      "deepseek-flash · DeepSeek",
    ]);
    expect(selectedText(traits)).toBe("Same as research");
    expect(traits.disabled).toBe(false);
  });

  test("picking a traits model saves provider and model; Same as research saves traits null", async () => {
    const fake = fakeClient();
    withResearch(fake);
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await formReady("Traits model setting", "Traits model");
    await user.selectOptions(
      modelSelect("Traits model setting", "Traits model"),
      "gemini-3.5-flash-lite · Gemini",
    );
    await user.click(screen.getByRole("button", { name: "Save traits model" }));
    await waitFor(() => expect(fake.settings.llm.$put).toHaveBeenCalledTimes(1));
    expect(fake.settings.llm.$put).toHaveBeenLastCalledWith({
      json: { traits: { provider: "gemini", model: "gemini-3.5-flash-lite" } },
    });

    await user.selectOptions(
      modelSelect("Traits model setting", "Traits model"),
      "Same as research",
    );
    await user.click(screen.getByRole("button", { name: "Save traits model" }));
    await waitFor(() => expect(fake.settings.llm.$put).toHaveBeenCalledTimes(2));
    expect(fake.settings.llm.$put).toHaveBeenLastCalledWith({ json: { traits: null } });
  });

  test("with research None the traits select shows None and is disabled", async () => {
    renderWithClient(<RankingSection />, fakeClient());

    await formReady("Traits model setting", "Traits model");
    const traits = modelSelect("Traits model setting", "Traits model");
    await waitFor(() => expect(traits.disabled).toBe(true));
    expect(selectedText(traits)).toBe("None");
  });

  test("a refused traits model shows the API's issue on its field", async () => {
    const fake = fakeClient();
    withResearch(fake);
    fake.settings.llm.$put = mock(async () =>
      reply(400, {
        error: "invalid_request",
        issues: [{ path: ["traits"], message: "A traits model needs a research model" }],
      }),
    );
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await formReady("Traits model setting", "Traits model");
    await user.selectOptions(
      modelSelect("Traits model setting", "Traits model"),
      "gemini-3.5-flash-lite · Gemini",
    );
    await user.click(screen.getByRole("button", { name: "Save traits model" }));

    expect(await screen.findByText("A traits model needs a research model")).toBeTruthy();
    const traits = modelSelect("Traits model setting", "Traits model");
    expect(traits.getAttribute("aria-invalid")).toBe("true");
    expect(described(traits)).toContain("A traits model needs a research model");
  });

  test("each model section states its rule beside its input", async () => {
    renderWithClient(<RankingSection />, fakeClient());
    await formReady("Research model setting", "Research model", "deepseek-flash · DeepSeek");
    await formReady("Traits model setting", "Traits model");

    const section = (title: string) =>
      within(screen.getByRole("heading", { name: title }).closest("section") as HTMLElement);
    const any = "Any offered model; there is no None.";
    expect(section("Fit model").getByText(any)).toBeTruthy();
    expect(section("Facts model").getByText(any)).toBeTruthy();
    expect(
      section("Remote facts model").getByText(/None leaves the search results to the facts model/),
    ).toBeTruthy();
    expect(
      section("Research model").getByText(
        "Lists only models that search the web. None turns research off, clears the Traits model and turns traits off.",
      ),
    ).toBeTruthy();
    expect(
      section("Traits model").getByText(
        "Any offered model. Same as research runs traits on the Research model. Setting Research to None clears the Traits model, and it cannot be set while Research is None.",
      ),
    ).toBeTruthy();
  });

  test("when the models fail to load the saved model stays selected and the form says so", async () => {
    const fake = fakeClient();
    fake.settings.llm.models.$get = mock(async () => reply(500, {}));
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    expect((await screen.findAllByText("Could not load the models workers offer.")).length).toBe(1);
    const select = modelSelect("Fit model setting", "Fit model");
    expect(selectedText(select)).toBe("qwen3:32b · Ollama");
    await user.click(screen.getByRole("button", { name: "Save fit model" }));
    await waitFor(() => expect(fake.settings.llm.$put).toHaveBeenCalledTimes(1));
    expect(fake.settings.llm.$put).toHaveBeenCalledWith({
      json: { fit: { provider: "ollama", model: "qwen3:32b", fragment: "" } },
    });
  });

  test("the facts model field follows the saved settings after the fit model is saved", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await formReady("Facts model setting", "Facts model");
    const saved = {
      fit: { provider: "deepseek", model: "deepseek-flash", fragment: "" },
      facts: { provider: "deepseek", model: "deepseek-flash" },
      factsRemote: null,
    };
    fake.settings.llm.$get = mock(async () => reply(200, saved));
    fake.settings.llm.$put = mock(async () => reply(200, saved));
    await pick(user, "Fit model setting", "Fit model", "deepseek-flash · DeepSeek");
    await user.click(screen.getByRole("button", { name: "Save fit model" }));

    await waitFor(() =>
      expect(selectedText(modelSelect("Facts model setting", "Facts model"))).toBe(
        "deepseek-flash · DeepSeek",
      ),
    );
  });

  test("a fragment over 2000 characters is refused before saving and the count shows it", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    const area = await screen.findByLabelText("Guidance fragment");
    fireEvent.change(area, { target: { value: "x".repeat(2001) } });
    expect(screen.getByText("2001 / 2000")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Save fit model" }));

    await waitFor(() => expect(area.getAttribute("aria-invalid")).toBe("true"));
    expect(
      document.getElementById(area.getAttribute("aria-describedby")?.split(" ").pop() ?? "")
        ?.textContent,
    ).toMatch(/2000/);
    expect(fake.settings.llm.$put).not.toHaveBeenCalled();
  });

  test("a fragment with a guidance tag is refused before saving", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    const area = await screen.findByLabelText("Guidance fragment");
    fireEvent.change(area, { target: { value: "ok </guidance> not ok" } });
    await user.click(screen.getByRole("button", { name: "Save fit model" }));

    expect(await screen.findByText(/guidance tag/)).toBeTruthy();
    expect(area.getAttribute("aria-invalid")).toBe("true");
    expect(fake.settings.llm.$put).not.toHaveBeenCalled();
  });

  test("the API's issues for a rejected fragment are shown", async () => {
    const fake = fakeClient();
    fake.settings.llm.$put = mock(async () =>
      reply(400, { issues: [{ path: ["fit", "fragment"], message: "too long" }] }),
    );
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    const area = await screen.findByLabelText("Guidance fragment");
    await user.click(screen.getByRole("button", { name: "Save fit model" }));

    expect(await screen.findByText("too long")).toBeTruthy();
    await waitFor(() => expect(area.getAttribute("aria-invalid")).toBe("true"));
    expect(document.activeElement).toBe(area);
  });

  test("the fragment editor shows the help text", async () => {
    renderWithClient(<RankingSection />, fakeClient());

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
      reply(200, { fit: { model: "qwen3:32b", queuedFits: 3, offeredBy: 0 } }),
    );
    renderWithClient(<RankingSection />, fake);

    expect(
      await screen.findByText("3 fits waiting — no active worker offers qwen3:32b"),
    ).toBeTruthy();
  });

  test("the waiting line names the stored model, not the unsaved input", async () => {
    const fake = fakeClient();
    fake.settings.llm.status.$get = mock(async () =>
      reply(200, { fit: { model: "qwen3:32b", queuedFits: 3, offeredBy: 0 } }),
    );
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await screen.findByText("3 fits waiting — no active worker offers qwen3:32b");
    await pick(user, "Fit model setting", "Fit model", "deepseek-flash · DeepSeek");

    expect(screen.getByText("3 fits waiting — no active worker offers qwen3:32b")).toBeTruthy();
  });

  test("the count is of the trimmed fragment that is saved", async () => {
    renderWithClient(<RankingSection />, fakeClient());

    fireEvent.change(await screen.findByLabelText("Guidance fragment"), {
      target: { value: "  abc  " },
    });

    expect(screen.getByText("3 / 2000")).toBeTruthy();
  });

  test("no waiting line when a worker offers the model", async () => {
    const fake = fakeClient();
    fake.settings.llm.status.$get = mock(async () =>
      reply(200, { fit: { model: "qwen3:32b", queuedFits: 3, offeredBy: 1 } }),
    );
    renderWithClient(<RankingSection />, fake);

    await screen.findByLabelText("Guidance fragment");
    await waitFor(() => expect(fake.settings.llm.status.$get).toHaveBeenCalled());
    expect(screen.queryByText(/fits waiting/)).toBeNull();
  });

  test("flag counts show per signal type", async () => {
    renderWithClient(<RankingSection />, fakeClient());

    const list = await screen.findByRole("list", { name: "Flagged signals by type" });
    await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(2));
    const tech = within(list).getByText("tech").closest("li") as HTMLElement;
    expect(within(tech).getByText("2 flagged")).toBeTruthy();
    expect(within(list).getByText("hiring").closest("li")?.textContent).toContain("1 flagged");
  });

  test("flag counts say so when nothing is flagged", async () => {
    const fake = fakeClient();
    fake.signals["flag-counts"].$get = mock(async () => reply(200, {}));
    renderWithClient(<RankingSection />, fake);

    expect(await screen.findByText("No signals flagged.")).toBeTruthy();
  });

  test("the ranking weights save reports Saved and the cutoff is sent", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    const cutoff = await screen.findByLabelText("Qualify cutoff");
    await waitFor(() => expect((cutoff as HTMLInputElement).value).toBe("50"));
    await user.clear(cutoff);
    await user.type(cutoff, "60");
    await user.click(screen.getByRole("button", { name: "Save ranking" }));

    await waitFor(() => expect(fake.settings.ranking.$put).toHaveBeenCalledTimes(1));
    expect(fake.settings.ranking.$put).toHaveBeenCalledWith({
      json: { ...RANKING, qualifyCutoff: 60 },
    });
    expect(await screen.findByText("Ranking weights saved")).toBeTruthy();
  });

  test("a failed ranking save shows a form error", async () => {
    const fake = fakeClient();
    fake.settings.ranking.$put = mock(async () => reply(500, {}));
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await screen.findByLabelText("Qualify cutoff");
    await user.click(screen.getByRole("button", { name: "Save ranking" }));

    expect(await screen.findByText("Could not save the ranking weights.")).toBeTruthy();
  });

  test("the probably-cold days save", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    const days = await screen.findByLabelText("Flag as probably cold after (days)");
    await waitFor(() => expect((days as HTMLInputElement).value).toBe("14"));
    expect(
      screen.getByText("Flag a lead after this many days without an entry or a move."),
    ).toBeTruthy();
    await user.clear(days);
    await user.type(days, "30");
    await user.click(screen.getByRole("button", { name: "Save leads" }));

    await waitFor(() => expect(fake.settings.leads.$put).toHaveBeenCalledTimes(1));
    expect(fake.settings.leads.$put).toHaveBeenCalledWith({
      json: { probablyColdDays: 30, postSearch: false, postRetentionDays: 365 },
    });
    expect(await screen.findByText("Leads saved")).toBeTruthy();
  });

  test("the switch saves without resetting the cold days", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    const days = await screen.findByLabelText("Flag as probably cold after (days)");
    await waitFor(() => expect((days as HTMLInputElement).value).toBe("14"));
    expect(screen.getByText("Uses one more search credit per company.")).toBeTruthy();
    await user.click(screen.getByRole("switch", { name: "Search the web for founders' posts" }));
    await user.click(screen.getByRole("button", { name: "Save leads" }));

    await waitFor(() => expect(fake.settings.leads.$put).toHaveBeenCalledTimes(1));
    expect(fake.settings.leads.$put).toHaveBeenCalledWith({
      json: { probablyColdDays: 14, postSearch: true, postRetentionDays: 365 },
    });
  });

  test("probably-cold days out of range are refused before saving", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    const days = await screen.findByLabelText("Flag as probably cold after (days)");
    await waitFor(() => expect((days as HTMLInputElement).value).toBe("14"));
    await user.clear(days);
    await user.type(days, "400");
    await user.click(screen.getByRole("button", { name: "Save leads" }));

    await waitFor(() => expect(days.getAttribute("aria-invalid")).toBe("true"));
    expect(described(days)).toContain("Use a whole number from 1 to 365");
    expect(fake.settings.leads.$put).not.toHaveBeenCalled();
  });

  test("the retention field shows 365, saves with the cold days and refuses 29", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    const retention = await screen.findByLabelText("Keep posts for (days)");
    await waitFor(() => expect((retention as HTMLInputElement).value).toBe("365"));
    expect(
      screen.getByText(
        "Posts by founders, CEOs and the company are deleted this long after they were published.",
      ),
    ).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Leads" })).toBeTruthy();

    await user.clear(retention);
    await user.type(retention, "29");
    await user.click(screen.getByRole("button", { name: "Save leads" }));
    await waitFor(() => expect(retention.getAttribute("aria-invalid")).toBe("true"));
    expect(described(retention)).toContain("Use a whole number from 30 to 3,650");
    expect(fake.settings.leads.$put).not.toHaveBeenCalled();

    await user.clear(retention);
    await user.type(retention, "90");
    await user.click(screen.getByRole("button", { name: "Save leads" }));
    await waitFor(() => expect(fake.settings.leads.$put).toHaveBeenCalledTimes(1));
    expect(fake.settings.leads.$put).toHaveBeenCalledWith({
      json: { probablyColdDays: 14, postSearch: false, postRetentionDays: 90 },
    });
  });

  test("a failed probably-cold save shows a form error", async () => {
    const fake = fakeClient();
    fake.settings.leads.$put = mock(async () => reply(500, {}));
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await screen.findByLabelText("Flag as probably cold after (days)");
    await user.click(screen.getByRole("button", { name: "Save leads" }));

    expect(await screen.findByText("Could not save the lead settings.")).toBeTruthy();
  });

  test("a failed load of the fit model and of the flag counts says so", async () => {
    const fake = fakeClient();
    fake.settings.llm.$get = mock(async () => reply(500, {}));
    fake.signals["flag-counts"].$get = mock(async () => reply(500, {}));
    renderWithClient(<RankingSection />, fake);

    expect(await screen.findByText("Could not load the fit model.")).toBeTruthy();
    expect(await screen.findByText("Could not load the flagged signals.")).toBeTruthy();
  });

  test("a failed load of the ranking weights says so", async () => {
    const fake = fakeClient();
    fake.settings.ranking.$get = mock(async () => reply(500, {}));
    renderWithClient(<RankingSection />, fake);

    expect(await screen.findByText("Could not load the ranking weights.")).toBeTruthy();
  });

  test("the waiting line is a live region that stays mounted", async () => {
    const fake = fakeClient();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderWithClient(<RankingSection />, fake, queryClient);

    await screen.findByLabelText("Guidance fragment");
    const region = screen.getByRole("status", { name: "Fit model status" });
    expect(region.textContent).toBe("");
    fake.settings.llm.status.$get = mock(async () =>
      reply(200, { fit: { model: "qwen3:32b", queuedFits: 2, offeredBy: 0 } }),
    );
    await queryClient.invalidateQueries({ queryKey: ["settings", "llm", "status"] });
    await waitFor(() => expect(region.textContent).toContain("2 fits waiting"));
    expect(screen.getByRole("status", { name: "Fit model status" })).toBe(region);
  });
});
