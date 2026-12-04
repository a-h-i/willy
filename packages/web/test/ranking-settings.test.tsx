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
  qualify: { provider: "ollama", model: "qwen3:32b", fragment: "" },
  facts: { provider: "ollama", model: "qwen3:32b" },
  factsRemote: null,
};

const MODELS = [
  { provider: "ollama", model: "qwen3:32b" },
  { provider: "openai", model: "deepseek-flash" },
];

const LEADS = { probablyColdDays: 14, postSearch: false, postRetentionDays: 365 };

const STATUS_OFFERED = { qualify: { model: "qwen3:32b", queuedFits: 0, offeredBy: 1 } };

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

  test("model and fragment save together and an invalid_model error is shown", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await screen.findByRole("form", { name: "LLM task" });
    const input = await otherModel(user, "LLM task", "llama3.3:70b");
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
    expect(input.getAttribute("aria-invalid")).toBe("true");
  });

  test("saving only the model keeps the stored fragment", async () => {
    const fake = fakeClient();
    fake.settings.llm.$get = mock(async () =>
      reply(200, {
        ...LLM,
        qualify: { provider: "ollama", model: "qwen3:32b", fragment: "Keep me." },
      }),
    );
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await screen.findByRole("form", { name: "LLM task" });
    await otherModel(user, "LLM task", "llama3.3:70b");
    await user.click(screen.getByRole("button", { name: "Save qualify settings" }));

    await waitFor(() => expect(fake.settings.llm.$put).toHaveBeenCalledTimes(1));
    expect(fake.settings.llm.$put).toHaveBeenCalledWith({
      json: { qualify: { provider: "ollama", model: "llama3.3:70b", fragment: "Keep me." } },
    });
  });

  test("the facts model saves without sending the qualify fields", async () => {
    const fake = fakeClient();
    fake.settings.llm.$get = mock(async () =>
      reply(200, { ...LLM, facts: { provider: "ollama", model: "gemma3:27b" } }),
    );
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    const input = await screen.findByLabelText("Facts model name");
    await waitFor(() => expect((input as HTMLInputElement).value).toBe("gemma3:27b"));
    await user.clear(input);
    await user.type(input, " qwen3:14b ");
    await user.click(screen.getByRole("button", { name: "Save facts model" }));

    await waitFor(() => expect(fake.settings.llm.$put).toHaveBeenCalledTimes(1));
    expect(fake.settings.llm.$put).toHaveBeenCalledWith({
      json: { facts: { provider: "ollama", model: "qwen3:14b" } },
    });
    expect(await screen.findByText("Saved; queued facts steps move to it")).toBeTruthy();

    fake.settings.llm.$put = mock(async () => reply(400, { error: "invalid_model" }));
    await user.clear(input);
    await user.type(input, "not a model");
    await user.click(screen.getByRole("button", { name: "Save facts model" }));
    expect(await screen.findByText(/not a valid model/i)).toBeTruthy();
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByLabelText("Model").getAttribute("aria-invalid")).not.toBe("true");
  });

  test("the remote facts model saves on its own and an empty field unsets it", async () => {
    const fake = fakeClient();
    const remote = { provider: "gemini", model: "gemini-2.5-flash" };
    fake.settings.llm.$get = mock(async () => reply(200, { ...LLM, factsRemote: remote }));
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    const input = await screen.findByLabelText("Remote facts model");
    await waitFor(() => expect((input as HTMLInputElement).value).toBe("gemini-2.5-flash"));
    await user.clear(input);
    await user.type(input, " gemini-3.5-flash ");
    await user.click(screen.getByRole("button", { name: "Save remote facts model" }));
    await waitFor(() => expect(fake.settings.llm.$put).toHaveBeenCalledTimes(1));
    expect(fake.settings.llm.$put).toHaveBeenCalledWith({
      json: { factsRemote: { provider: "gemini", model: "gemini-3.5-flash" } },
    });
    expect(
      await screen.findByText(
        "Saved; queued remote facts steps move to it, or end when no worker offered it within the last day",
      ),
    ).toBeTruthy();

    await user.clear(input);
    await user.click(screen.getByRole("button", { name: "Save remote facts model" }));
    await waitFor(() => expect(fake.settings.llm.$put).toHaveBeenCalledTimes(2));
    expect(fake.settings.llm.$put).toHaveBeenLastCalledWith({ json: { factsRemote: null } });
    expect(await screen.findByText("Saved; queued remote facts steps end")).toBeTruthy();
  });

  test("a remote model name with spaces or capitals is refused before saving", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    const input = await screen.findByLabelText("Remote facts model");
    await user.type(input, "Gemini Flash");
    await user.click(screen.getByRole("button", { name: "Save remote facts model" }));

    expect(await screen.findByText(/not a valid model/i)).toBeTruthy();
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(fake.settings.llm.$put).not.toHaveBeenCalled();
  });

  test("a facts model that is not a valid model name is refused before saving", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await modelSelectLoaded("Facts model setting", "Facts model");
    await user.selectOptions(screen.getByLabelText("Facts model"), "Other model…");
    const input = screen.getByLabelText("Facts model name");
    await user.type(input, "bad name!");
    await user.click(screen.getByRole("button", { name: "Save facts model" }));

    expect(await screen.findByText(/not a valid model/i)).toBeTruthy();
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(fake.settings.llm.$put).not.toHaveBeenCalled();
  });

  test("the facts model field follows the saved settings after the qualify model is saved", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    const facts = await screen.findByLabelText("Facts model");
    await waitFor(() => expect((facts as HTMLInputElement).value).toBe("qwen3:32b"));
    const saved = {
      qualify: { provider: "ollama", model: "llama3.3:70b", fragment: "" },
      facts: { provider: "ollama", model: "llama3.3:70b" },
    };
    fake.settings.llm.$get = mock(async () => reply(200, saved));
    fake.settings.llm.$put = mock(async () => reply(200, saved));
    await otherModel(user, "LLM task", "llama3.3:70b");
    await user.click(screen.getByRole("button", { name: "Save qualify settings" }));

    await waitFor(() =>
      expect(modelValue("Facts model setting", "Facts model name")).toBe("llama3.3:70b"),
    );
  });

  const formOf = (name: string) => within(screen.getByRole("form", { name }));
  const modelSelect = (name: string, label: string) =>
    formOf(name).queryByLabelText(label) as HTMLSelectElement | null;
  const modelSelectLoaded = (name: string, label: string) =>
    waitFor(() => expect(modelSelect(name, label)?.tagName).toBe("SELECT"));
  const modelValue = (name: string, label: string) =>
    (formOf(name).queryByLabelText(label) as HTMLInputElement | HTMLSelectElement | null)?.value;
  const otherModel = async (
    user: ReturnType<typeof userEvent.setup>,
    name: string,
    value: string,
  ) => {
    await modelSelectLoaded(name, "Model");
    await user.selectOptions(formOf(name).getByLabelText("Model"), "Other model…");
    const input = formOf(name).getByLabelText("Model name");
    await user.type(input, value);
    return input;
  };
  const optionTexts = (select: HTMLSelectElement | null) =>
    Array.from(select?.options ?? []).map((o) => o.textContent);

  test("the qualify form saves the chosen provider with the model", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await screen.findByRole("form", { name: "LLM task" });
    const form = formOf("LLM task");
    await user.selectOptions(form.getByLabelText("Provider"), "OpenAI-compatible");
    await modelSelectLoaded("LLM task", "Model");
    await user.selectOptions(form.getByLabelText("Model"), "deepseek-flash");
    await user.click(screen.getByRole("button", { name: "Save qualify settings" }));

    await waitFor(() => expect(fake.settings.llm.$put).toHaveBeenCalledTimes(1));
    expect(fake.settings.llm.$put).toHaveBeenCalledWith({
      json: { qualify: { provider: "openai", model: "deepseek-flash", fragment: "" } },
    });
  });

  test("Other model reveals an input, and a typed name saves", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await screen.findByRole("form", { name: "LLM task" });
    const form = formOf("LLM task");
    await user.selectOptions(form.getByLabelText("Provider"), "OpenAI-compatible");
    await modelSelectLoaded("LLM task", "Model");
    expect(form.queryByLabelText("Model name")).toBeNull();
    await user.selectOptions(form.getByLabelText("Model"), "Other model…");
    await user.type(form.getByLabelText("Model name"), "deepseek-pro");
    await user.click(screen.getByRole("button", { name: "Save qualify settings" }));

    await waitFor(() => expect(fake.settings.llm.$put).toHaveBeenCalledTimes(1));
    expect(fake.settings.llm.$put).toHaveBeenCalledWith({
      json: { qualify: { provider: "openai", model: "deepseek-pro", fragment: "" } },
    });
  });

  test("a saved name no worker offers opens in Other model with the name in the input", async () => {
    const fake = fakeClient();
    fake.settings.llm.$get = mock(async () =>
      reply(200, { ...LLM, qualify: { provider: "ollama", model: "old-model", fragment: "" } }),
    );
    renderWithClient(<RankingSection />, fake);

    await modelSelectLoaded("LLM task", "Model");
    expect(modelSelect("LLM task", "Model")?.selectedOptions[0]?.textContent).toBe("Other model…");
    expect((formOf("LLM task").getByLabelText("Model name") as HTMLInputElement).value).toBe(
      "old-model",
    );
    expect(screen.queryByText("No connected worker offers old-model.")?.textContent).toBe(
      "No connected worker offers old-model.",
    );
  });

  test("clearing the name in Other model keeps the input mounted and focused", async () => {
    const fake = fakeClient();
    fake.settings.llm.$get = mock(async () =>
      reply(200, { ...LLM, qualify: { provider: "ollama", model: "old-model", fragment: "" } }),
    );
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await modelSelectLoaded("LLM task", "Model");
    const input = formOf("LLM task").getByLabelText("Model name") as HTMLInputElement;
    await user.clear(input);
    const after = formOf("LLM task").queryByLabelText("Model name") as HTMLInputElement | null;
    expect(after?.value).toBe("");
    expect(document.activeElement).toBe(after);
  });

  test("the remote facts select lists the offered models and saves the chosen one", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await screen.findByRole("form", { name: "Remote facts model setting" });
    const form = formOf("Remote facts model setting");
    await user.selectOptions(form.getByLabelText("Provider"), "OpenAI-compatible");
    await modelSelectLoaded("Remote facts model setting", "Remote facts model");
    expect(optionTexts(modelSelect("Remote facts model setting", "Remote facts model"))).toEqual([
      "Choose a model",
      "deepseek-flash",
      "Other model…",
    ]);
    await user.selectOptions(form.getByLabelText("Remote facts model"), "deepseek-flash");
    await user.click(screen.getByRole("button", { name: "Save remote facts model" }));

    await waitFor(() => expect(fake.settings.llm.$put).toHaveBeenCalledTimes(1));
    expect(fake.settings.llm.$put).toHaveBeenCalledWith({
      json: { factsRemote: { provider: "openai", model: "deepseek-flash" } },
    });
  });

  test("the Research model picker lists only models offered with search", async () => {
    const fake = fakeClient();
    fake.settings.llm.models.$get = mock(async () =>
      reply(200, [
        { provider: "openai", model: "deepseek-flash", search: true },
        { provider: "openai", model: "gpt-x", search: false },
      ]),
    );
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await screen.findByRole("form", { name: "Research model setting" });
    const form = formOf("Research model setting");
    await waitFor(() =>
      expect(optionTexts(form.getByLabelText("Research model") as HTMLSelectElement)).toEqual([
        "None (research off)",
        "deepseek-flash",
      ]),
    );
    await user.selectOptions(form.getByLabelText("Research model"), "deepseek-flash");
    await user.click(screen.getByRole("button", { name: "Save research model" }));

    await waitFor(() => expect(fake.settings.llm.$put).toHaveBeenCalledTimes(1));
    expect(fake.settings.llm.$put).toHaveBeenCalledWith({
      json: { research: { provider: "openai", model: "deepseek-flash" } },
    });
  });

  test("choosing None saves research off, and a saved model no longer offered stays listed", async () => {
    const saved = { provider: "openai", model: "gone-model" };
    const fake = fakeClient();
    fake.settings.llm.$get = mock(async () => reply(200, { ...LLM, research: saved }));
    fake.settings.llm.models.$get = mock(async () =>
      reply(200, [{ provider: "openai", model: "deepseek-flash", search: true }]),
    );
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await screen.findByRole("form", { name: "Research model setting" });
    const form = formOf("Research model setting");
    await waitFor(() =>
      expect(optionTexts(form.getByLabelText("Research model") as HTMLSelectElement)).toEqual([
        "None (research off)",
        "deepseek-flash",
        "gone-model",
      ]),
    );
    expect((form.getByLabelText("Research model") as HTMLSelectElement).value).not.toBe("");
    await user.selectOptions(form.getByLabelText("Research model"), "None (research off)");
    await user.click(screen.getByRole("button", { name: "Save research model" }));

    await waitFor(() => expect(fake.settings.llm.$put).toHaveBeenCalledTimes(1));
    expect(fake.settings.llm.$put).toHaveBeenCalledWith({ json: { research: null } });
    expect(await screen.findByText("Saved; research is off")).toBeTruthy();
  });

  test("the facts model form saves a provider and an offered model", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await screen.findByRole("form", { name: "Facts model setting" });
    const form = formOf("Facts model setting");
    await user.selectOptions(form.getByLabelText("Provider"), "OpenAI-compatible");
    await modelSelectLoaded("Facts model setting", "Facts model");
    expect(optionTexts(modelSelect("Facts model setting", "Facts model"))).toEqual([
      "Choose a model",
      "deepseek-flash",
      "Other model…",
    ]);
    await user.selectOptions(form.getByLabelText("Facts model"), "deepseek-flash");
    await user.click(screen.getByRole("button", { name: "Save facts model" }));

    await waitFor(() => expect(fake.settings.llm.$put).toHaveBeenCalledTimes(1));
    expect(fake.settings.llm.$put).toHaveBeenCalledWith({
      json: { facts: { provider: "openai", model: "deepseek-flash" } },
    });
    expect(await screen.findByText("Saved; queued facts steps move to it")).toBeTruthy();
  });

  test("a failed models query shows a text input and no hint", async () => {
    const fake = fakeClient();
    fake.settings.llm.models.$get = mock(async () => reply(500, {}));
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await screen.findByRole("form", { name: "LLM task" });
    const form = formOf("LLM task");
    await user.selectOptions(form.getByLabelText("Provider"), "OpenAI-compatible");
    await waitFor(() => expect(fake.settings.llm.models.$get).toHaveBeenCalled());
    await user.type(form.getByLabelText("Model"), "deepseek-flash");
    expect(form.getByLabelText("Model").tagName).toBe("INPUT");
    expect(screen.queryByText(/No connected worker offers/)).toBeNull();
  });

  test("while the models are loading no hint shows, and a provider switch keeps the name", async () => {
    const fake = fakeClient();
    fake.settings.llm.models.$get = mock(() => new Promise<never>(() => {}));
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await screen.findByRole("form", { name: "LLM task" });
    const form = formOf("LLM task");
    await waitFor(() =>
      expect((form.getByLabelText("Model") as HTMLInputElement).value).toBe("qwen3:32b"),
    );
    await user.selectOptions(form.getByLabelText("Provider"), "OpenAI-compatible");
    await waitFor(() =>
      expect((form.getByLabelText("Provider") as HTMLSelectElement).value).toBe("openai"),
    );
    expect((form.getByLabelText("Model") as HTMLInputElement).value).toBe("qwen3:32b");
    expect(screen.queryByText(/No connected worker offers/)).toBeNull();
  });

  test("the model select lists the models connected workers offer for the chosen provider", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await screen.findByRole("form", { name: "LLM task" });
    const form = formOf("LLM task");
    await user.selectOptions(form.getByLabelText("Provider"), "OpenAI-compatible");
    await modelSelectLoaded("LLM task", "Model");
    expect(optionTexts(modelSelect("LLM task", "Model"))).toEqual([
      "Choose a model",
      "deepseek-flash",
      "Other model…",
    ]);
    await user.selectOptions(form.getByLabelText("Provider"), "Ollama");
    await waitFor(() =>
      expect(optionTexts(modelSelect("LLM task", "Model"))).toEqual([
        "Choose a model",
        "qwen3:32b",
        "Other model…",
      ]),
    );
  });

  test("the remote facts model saves an OpenAI-compatible model", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await screen.findByRole("form", { name: "Remote facts model setting" });
    const form = formOf("Remote facts model setting");
    await user.selectOptions(form.getByLabelText("Provider"), "OpenAI-compatible");
    await modelSelectLoaded("Remote facts model setting", "Remote facts model");
    await user.selectOptions(form.getByLabelText("Remote facts model"), "Other model…");
    await user.type(form.getByLabelText("Remote facts model name"), "deepseek-v4-pro");
    await user.click(screen.getByRole("button", { name: "Save remote facts model" }));

    await waitFor(() => expect(fake.settings.llm.$put).toHaveBeenCalledTimes(1));
    expect(fake.settings.llm.$put).toHaveBeenCalledWith({
      json: { factsRemote: { provider: "openai", model: "deepseek-v4-pro" } },
    });
  });

  test("an OpenAI-compatible model name with capitals is refused before saving", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await screen.findByRole("form", { name: "Remote facts model setting" });
    const form = formOf("Remote facts model setting");
    await user.selectOptions(form.getByLabelText("Provider"), "OpenAI-compatible");
    await modelSelectLoaded("Remote facts model setting", "Remote facts model");
    await user.selectOptions(form.getByLabelText("Remote facts model"), "Other model…");
    const input = form.getByLabelText("Remote facts model name");
    await user.type(input, "DeepSeek-V3");
    await user.click(screen.getByRole("button", { name: "Save remote facts model" }));

    expect(await screen.findByText("That is not a valid model name.")).toBeTruthy();
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(fake.settings.llm.$put).not.toHaveBeenCalled();
  });

  test("the forms show the stored provider", async () => {
    const fake = fakeClient();
    fake.settings.llm.$get = mock(async () =>
      reply(200, {
        ...LLM,
        qualify: { provider: "openai", model: "deepseek-flash", fragment: "" },
      }),
    );
    renderWithClient(<RankingSection />, fake);

    await waitFor(() =>
      expect(
        (formOf("LLM task").getByLabelText("Provider") as HTMLSelectElement).selectedOptions[0]
          ?.textContent,
      ).toBe("OpenAI-compatible"),
    );
  });

  test("with fits on an OpenAI-compatible model the facts model field still shows the Ollama model", async () => {
    const fake = fakeClient();
    const stored = {
      qualify: { provider: "openai", model: "deepseek-flash", fragment: "" },
      facts: { provider: "ollama", model: "qwen3:32b" },
      factsRemote: null,
    };
    fake.settings.llm.$get = mock(async () => reply(200, stored));
    fake.settings.llm.$put = mock(async () => reply(200, stored));
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    const facts = await screen.findByLabelText("Facts model");
    await waitFor(() => expect((facts as HTMLInputElement).value).toBe("qwen3:32b"));
    await user.click(screen.getByRole("button", { name: "Save qualify settings" }));
    await waitFor(() => expect(fake.settings.llm.$put).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(fake.settings.llm.$get.mock.calls.length).toBeGreaterThan(1));
    expect((screen.getByLabelText("Facts model") as HTMLInputElement).value).toBe("qwen3:32b");
  });

  test("switching provider clears a name the new provider does not offer and keeps an offered one", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await screen.findByRole("form", { name: "LLM task" });
    const form = formOf("LLM task");
    const value = () => modelValue("LLM task", "Model");
    await modelSelectLoaded("LLM task", "Model");
    await waitFor(() => expect(value()).toBe("qwen3:32b"));
    await user.selectOptions(form.getByLabelText("Provider"), "OpenAI-compatible");
    await waitFor(() => expect(value()).toBe(""));
    await user.selectOptions(form.getByLabelText("Model"), "deepseek-flash");
    await user.selectOptions(form.getByLabelText("Provider"), "Ollama");
    await waitFor(() => expect(value()).toBe(""));
    await user.selectOptions(form.getByLabelText("Model"), "qwen3:32b");
    await user.selectOptions(form.getByLabelText("Provider"), "Gemini");
    await waitFor(() => expect(value()).toBe(""));
  });

  test("an offered name survives a provider switch to a provider that offers it too", async () => {
    const fake = fakeClient();
    fake.settings.llm.models.$get = mock(async () =>
      reply(200, [
        { provider: "ollama", model: "shared-name" },
        { provider: "openai", model: "shared-name" },
      ]),
    );
    fake.settings.llm.$get = mock(async () =>
      reply(200, { ...LLM, qualify: { provider: "ollama", model: "shared-name", fragment: "" } }),
    );
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await screen.findByRole("form", { name: "LLM task" });
    const form = formOf("LLM task");
    await modelSelectLoaded("LLM task", "Model");
    await waitFor(() => expect(modelValue("LLM task", "Model")).toBe("shared-name"));
    await user.selectOptions(form.getByLabelText("Provider"), "OpenAI-compatible");
    await waitFor(() =>
      expect((form.getByLabelText("Provider") as HTMLSelectElement).value).toBe("openai"),
    );
    expect(modelValue("LLM task", "Model")).toBe("shared-name");
  });

  test("an invalid OpenAI-compatible name shows its error while typing", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await screen.findByRole("form", { name: "LLM task" });
    const form = formOf("LLM task");
    await user.selectOptions(form.getByLabelText("Provider"), "OpenAI-compatible");
    await modelSelectLoaded("LLM task", "Model");
    await user.selectOptions(form.getByLabelText("Model"), "Other model…");
    const model = form.getByLabelText("Model name");
    await user.type(model, "DeepSeek-V3");
    await waitFor(() =>
      expect(screen.queryByText("That is not a valid model name.")?.textContent).toBe(
        "That is not a valid model name.",
      ),
    );
    expect(model.getAttribute("aria-invalid")).toBe("true");
    await user.clear(model);
    await user.type(model, "deepseek-flash");
    await waitFor(() =>
      expect(screen.queryByText("That is not a valid model name.")?.textContent).toBeUndefined(),
    );
  });

  test("a provider no worker offers says so, and a name nobody offers warns but still saves", async () => {
    const fake = fakeClient();
    fake.settings.llm.models.$get = mock(async () => reply(200, []));
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await screen.findByRole("form", { name: "LLM task" });
    const form = formOf("LLM task");
    await user.selectOptions(form.getByLabelText("Provider"), "OpenAI-compatible");
    await waitFor(() =>
      expect(
        screen.queryByText(/No connected worker offers any OpenAI-compatible model right now/)
          ?.textContent,
      ).toContain("right now"),
    );
    const model = form.getByLabelText("Model");
    await user.type(model, "deepseek-flash");
    await waitFor(() =>
      expect(screen.queryByText("No connected worker offers deepseek-flash.")?.textContent).toBe(
        "No connected worker offers deepseek-flash.",
      ),
    );
    expect(screen.queryByText(/right now/)).toBeNull();
    await user.click(screen.getByRole("button", { name: "Save qualify settings" }));
    await waitFor(() => expect(fake.settings.llm.$put).toHaveBeenCalledTimes(1));
    expect(fake.settings.llm.$put).toHaveBeenCalledWith({
      json: { qualify: { provider: "openai", model: "deepseek-flash", fragment: "" } },
    });
  });

  test("Gemini has no model list: typing a name shows no warning and saves", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await screen.findByRole("form", { name: "LLM task" });
    const form = formOf("LLM task");
    await user.selectOptions(form.getByLabelText("Provider"), "Gemini");
    await user.type(form.getByLabelText("Model"), "gemini-3.5-flash");
    expect(screen.queryByText(/No connected worker offers/)).toBeNull();
    await user.click(screen.getByRole("button", { name: "Save qualify settings" }));
    await waitFor(() => expect(fake.settings.llm.$put).toHaveBeenCalledTimes(1));
    expect(fake.settings.llm.$put).toHaveBeenCalledWith({
      json: { qualify: { provider: "gemini", model: "gemini-3.5-flash", fragment: "" } },
    });
  });

  test("a fragment over 2000 characters is refused before saving and the count shows it", async () => {
    const fake = fakeClient();
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    const area = await screen.findByLabelText("Guidance fragment");
    fireEvent.change(area, { target: { value: "x".repeat(2001) } });
    expect(screen.getByText("2001 / 2000")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Save qualify settings" }));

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
    await user.click(screen.getByRole("button", { name: "Save qualify settings" }));

    expect(await screen.findByText(/guidance tag/)).toBeTruthy();
    expect(area.getAttribute("aria-invalid")).toBe("true");
    expect(fake.settings.llm.$put).not.toHaveBeenCalled();
  });

  test("the API's issues for a rejected fragment are shown", async () => {
    const fake = fakeClient();
    fake.settings.llm.$put = mock(async () =>
      reply(400, { issues: [{ path: ["qualify", "fragment"], message: "too long" }] }),
    );
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    const area = await screen.findByLabelText("Guidance fragment");
    await user.click(screen.getByRole("button", { name: "Save qualify settings" }));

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
      reply(200, { qualify: { model: "qwen3:32b", queuedFits: 3, offeredBy: 0 } }),
    );
    renderWithClient(<RankingSection />, fake);

    expect(
      await screen.findByText("3 fits waiting — no active worker offers qwen3:32b"),
    ).toBeTruthy();
  });

  test("the waiting line names the stored model, not the unsaved input", async () => {
    const fake = fakeClient();
    fake.settings.llm.status.$get = mock(async () =>
      reply(200, { qualify: { model: "qwen3:32b", queuedFits: 3, offeredBy: 0 } }),
    );
    renderWithClient(<RankingSection />, fake);
    const user = userEvent.setup();

    await screen.findByText("3 fits waiting — no active worker offers qwen3:32b");
    await otherModel(user, "LLM task", "llama3.3:70b");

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
      reply(200, { qualify: { model: "qwen3:32b", queuedFits: 3, offeredBy: 1 } }),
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

  test("a failed load of the qualify settings and of the flag counts says so", async () => {
    const fake = fakeClient();
    fake.settings.llm.$get = mock(async () => reply(500, {}));
    fake.signals["flag-counts"].$get = mock(async () => reply(500, {}));
    renderWithClient(<RankingSection />, fake);

    expect(await screen.findByText("Could not load the qualify settings.")).toBeTruthy();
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
    const region = screen.getByRole("status", { name: "LLM task status" });
    expect(region.textContent).toBe("");
    fake.settings.llm.status.$get = mock(async () =>
      reply(200, { qualify: { model: "qwen3:32b", queuedFits: 2, offeredBy: 0 } }),
    );
    await queryClient.invalidateQueries({ queryKey: ["settings", "llm", "status"] });
    await waitFor(() => expect(region.textContent).toContain("2 fits waiting"));
    expect(screen.getByRole("status", { name: "LLM task status" })).toBe(region);
  });
});
