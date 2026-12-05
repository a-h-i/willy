import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  FactsModelSettingSchema,
  FactsRemoteSettingSchema,
  FRAGMENT_MAX_CHARS,
  type LlmProviderName,
  LlmSettingsPatchSchema,
  type LlmStatus,
  modelCapability,
  type OfferedModel,
  ResearchModelSettingSchema,
  type ResolvedLlmSettings,
  TraitsModelSettingSchema,
} from "@willy/shared";
import { type SubmitEvent, useState } from "react";
import { guarded, unwrap } from "../../api";
import { useClient } from "../../client-context";
import { Button } from "../../ui/button";
import { Field, Form, FormActions, FormErrors, Select, Textarea } from "../../ui/field";
import { type FormIssue, useProblems } from "../../ui/form-problems";
import { Section } from "../../ui/section";
import { type UnsavedReporter, useUnsaved } from "../../ui/unsaved";

interface LlmRejection {
  error?: string;
  issues?: FormIssue[];
}

const FRAGMENT_HELP =
  "Fragments add facts and priorities. A fragment that changes how strictly to score shifts this task's scores against the rest of the leads.";

function useWaitingFits() {
  const client = useClient();
  const status = useQuery({
    queryKey: ["settings", "llm", "status"],
    refetchInterval: 30_000,
    queryFn: async () => unwrap<LlmStatus>(await client.settings.llm.status.$get()),
  });
  const qualify = status.data?.qualify;
  if (!qualify || qualify.offeredBy > 0 || qualify.queuedFits === 0) return "";
  return `${qualify.queuedFits} fits waiting — no active worker offers ${qualify.model}`;
}

function useLlmSettings() {
  const client = useClient();
  return useQuery({
    queryKey: ["settings", "llm"],
    queryFn: async () => unwrap<ResolvedLlmSettings>(await client.settings.llm.$get()),
  });
}

const PROVIDER_LABELS: Record<LlmProviderName, string> = {
  ollama: "Ollama",
  gemini: "Gemini",
  openai: "OpenAI-compatible",
  deepseek: "DeepSeek",
  anthropic: "Anthropic",
};

function useOfferedModels() {
  const client = useClient();
  return useQuery({
    queryKey: ["settings", "llm", "models"],
    queryFn: async () => unwrap<OfferedModel[]>(await client.settings.llm.models.$get()),
  });
}

interface ModelChoiceValue {
  provider: LlmProviderName;
  model: string;
}

const NONE = "";
const ANY_MODEL_RULE = "Any offered model; there is no None.";
const RESEARCH_RULE =
  "Lists only models that search the web. None turns research off, clears the Traits model and turns traits off.";
const TRAITS_RULE =
  "Any offered model. Same as research runs traits on the Research model. Setting Research to None clears the Traits model, and it cannot be set while Research is None.";
const KEY_SEPARATOR = "\u0000";

const keyOf = (m: ModelChoiceValue) => `${m.provider}${KEY_SEPARATOR}${m.model}`;
const sameModel = (a: ModelChoiceValue, b: ModelChoiceValue) =>
  a.provider === b.provider &&
  (modelCapability(a.provider, a.model) ?? a.model) ===
    (modelCapability(b.provider, b.model) ?? b.model);
const labelOf = (m: ModelChoiceValue) => `${m.model} · ${PROVIDER_LABELS[m.provider]}`;

/** One select over the models connected workers offer, with the saved model kept even when none offers it. */
function ModelSelect({
  label,
  value,
  onChange,
  optional,
  emptyLabel = "None",
  disabled,
  searchOnly,
  help,
  error,
}: {
  label: string;
  value: ModelChoiceValue | null;
  onChange: (value: ModelChoiceValue | null) => void;
  optional?: boolean;
  emptyLabel?: string;
  disabled?: boolean;
  searchOnly?: boolean;
  help?: string;
  error?: string;
}) {
  const models = useOfferedModels();
  const offered: ModelChoiceValue[] = (models.data ?? [])
    .filter((m) => !searchOnly || m.search)
    .map((m) => ({ provider: m.provider, model: m.model }));
  const entries = offered.map((m) => ({ choice: m, text: labelOf(m) }));
  const match = value ? offered.find((m) => sameModel(m, value)) : undefined;
  if (value && !match) {
    const gone = models.isSuccess ? " — not offered right now" : "";
    entries.push({ choice: value, text: `${labelOf(value)}${gone}` });
  }
  return (
    <Field label={label} help={help} error={error}>
      <Select
        disabled={disabled}
        value={value ? keyOf(match ?? value) : NONE}
        onChange={(e) =>
          onChange(entries.find((o) => keyOf(o.choice) === e.target.value)?.choice ?? null)
        }
      >
        {optional && <option value={NONE}>{emptyLabel}</option>}
        {entries.map((o) => (
          <option key={keyOf(o.choice)} value={keyOf(o.choice)}>
            {o.text}
          </option>
        ))}
      </Select>
    </Field>
  );
}

function ModelsLoadError() {
  const models = useOfferedModels();
  if (!models.isError) return null;
  return (
    <p role="alert" className="m-0 text-caption text-danger-text">
      Could not load the models workers offer.
    </p>
  );
}

/** The qualify task's model and guidance fragment, and the facts, remote facts, research and traits models. */
export function LlmTaskForm({ markUnsaved }: { markUnsaved?: (form: string) => UnsavedReporter }) {
  const llm = useLlmSettings();
  const waiting = useWaitingFits();
  return (
    <>
      <ModelsLoadError />
      <QualifySection llm={llm} waiting={waiting} onUnsavedChange={markUnsaved?.("qualify")} />
      <Section
        title="Facts model"
        caption="The model that reads a company's own pages for its team size, headquarters, founding year and leaders."
      >
        {llm.isError && (
          <p role="alert" className="m-0 text-caption text-danger-text">
            Could not load the facts model.
          </p>
        )}
        {llm.data && (
          <FactsModelFields
            key={`${llm.data.facts.provider}:${llm.data.facts.model}`}
            initial={llm.data}
            onUnsavedChange={markUnsaved?.("facts")}
          />
        )}
      </Section>
      <Section
        title="Remote facts model"
        caption="A second model that also reads a company's search results, when a worker offers it. None leaves the search results to the facts model."
      >
        {llm.data && (
          <FactsRemoteFields
            key={`${llm.data.factsRemote?.provider ?? ""}:${llm.data.factsRemote?.model ?? ""}`}
            initial={llm.data}
            onUnsavedChange={markUnsaved?.("factsRemote")}
          />
        )}
      </Section>
      <Section
        title="Research model"
        caption="A searching model that researches a company on the web."
      >
        {llm.data && (
          <ResearchFields
            key={`${llm.data.research?.provider ?? ""}:${llm.data.research?.model ?? ""}`}
            initial={llm.data}
            onUnsavedChange={markUnsaved?.("research")}
          />
        )}
      </Section>
      <Section title="Traits model" caption="The model that reads a research brief into traits.">
        {llm.data && (
          <TraitsFields
            key={`${llm.data.research?.provider ?? ""}:${llm.data.research?.model ?? ""}:${llm.data.traits?.provider ?? ""}:${llm.data.traits?.model ?? ""}`}
            initial={llm.data}
            onUnsavedChange={markUnsaved?.("traits")}
          />
        )}
      </Section>
    </>
  );
}

function QualifySection({
  llm,
  waiting,
  onUnsavedChange,
}: {
  llm: ReturnType<typeof useLlmSettings>;
  waiting: string;
  onUnsavedChange?: UnsavedReporter;
}) {
  return (
    <Section
      title="Qualify LLM task"
      caption={
        <span role="status" aria-label="LLM task status" className="text-danger-text">
          {waiting}
        </span>
      }
    >
      {llm.isError && (
        <p role="alert" className="m-0 text-caption text-danger-text">
          Could not load the qualify settings.
        </p>
      )}
      {llm.data && <LlmTaskFields initial={llm.data} onUnsavedChange={onUnsavedChange} />}
    </Section>
  );
}

function LlmTaskFields({
  initial,
  onUnsavedChange,
}: {
  initial: ResolvedLlmSettings;
  onUnsavedChange?: UnsavedReporter;
}) {
  const client = useClient();
  const queryClient = useQueryClient();
  const [choice, setChoice] = useState<ModelChoiceValue>({
    provider: initial.qualify.provider,
    model: initial.qualify.model,
  });
  const [fragment, setFragment] = useState(initial.qualify.fragment);
  const problems = useProblems(["qualify.model", "qualify.fragment"]);
  const [saved, setSaved] = useState(false);
  const { markSaved } = useUnsaved({ choice, fragment }, onUnsavedChange);

  const save = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return guarded(
      async () => {
        setSaved(false);
        const parsed = LlmSettingsPatchSchema.safeParse({
          qualify: { provider: choice.provider, model: choice.model.trim(), fragment },
        });
        if (!parsed.success) return problems.issues(parsed.error.issues);
        const res = await client.settings.llm.$put({ json: parsed.data });
        if (!res.ok) {
          const body = res.status === 400 ? ((await res.json()) as LlmRejection) : null;
          if (body?.error === "invalid_model")
            return problems.fieldError("qualify.model", "That is not a valid model name.");
          if (body?.issues?.length) return problems.issues(body.issues);
          return problems.reject("Could not save the qualify settings.");
        }
        problems.clear();
        setSaved(true);
        markSaved();
        await queryClient.invalidateQueries({ queryKey: ["settings", "llm"] });
      },
      (msg) => problems.reject(msg),
    );
  };

  return (
    <Form aria-label="LLM task" onSubmit={save}>
      <ModelSelect
        label="Model"
        value={choice}
        onChange={(v) => v && setChoice(v)}
        help={ANY_MODEL_RULE}
        error={problems.fields["qualify.model"]}
      />
      <Field
        label="Guidance fragment"
        help={FRAGMENT_HELP}
        error={problems.fields["qualify.fragment"]}
      >
        <Textarea rows={5} value={fragment} onChange={(e) => setFragment(e.target.value)} />
        <p className="m-0 text-caption text-ink-muted">{`${fragment.trim().length} / ${FRAGMENT_MAX_CHARS}`}</p>
      </Field>
      <FormErrors lines={problems.lines} attempt={problems.attempt} />
      <FormActions status={saved ? "Saved; applies to the next fit a worker picks up" : undefined}>
        <Button type="submit">Save qualify settings</Button>
      </FormActions>
    </Form>
  );
}

function FactsModelFields({
  initial,
  onUnsavedChange,
}: {
  initial: ResolvedLlmSettings;
  onUnsavedChange?: UnsavedReporter;
}) {
  const client = useClient();
  const queryClient = useQueryClient();
  const [choice, setChoice] = useState<ModelChoiceValue>(initial.facts);
  const problems = useProblems(["facts.model"]);
  const [saved, setSaved] = useState(false);
  const { markSaved } = useUnsaved(choice, onUnsavedChange);

  const save = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return guarded(
      async () => {
        setSaved(false);
        const parsed = FactsModelSettingSchema.safeParse({
          provider: choice.provider,
          model: choice.model.trim(),
        });
        if (!parsed.success) {
          return problems.issues(
            parsed.error.issues.map((i) => ({ ...i, path: ["facts", ...i.path] })),
          );
        }
        const res = await client.settings.llm.$put({ json: { facts: parsed.data } });
        if (!res.ok) {
          const body = res.status === 400 ? ((await res.json()) as LlmRejection) : null;
          if (body?.error === "invalid_model")
            return problems.fieldError("facts.model", "That is not a valid model name.");
          if (body?.issues?.length) return problems.issues(body.issues);
          return problems.reject("Could not save the facts model.");
        }
        problems.clear();
        setSaved(true);
        markSaved();
        await queryClient.invalidateQueries({ queryKey: ["settings", "llm"] });
      },
      (msg) => problems.reject(msg),
    );
  };

  return (
    <Form aria-label="Facts model setting" onSubmit={save}>
      <ModelSelect
        label="Facts model"
        value={choice}
        onChange={(v) => v && setChoice(v)}
        help={ANY_MODEL_RULE}
        error={problems.fields["facts.model"]}
      />
      <FormErrors lines={problems.lines} attempt={problems.attempt} />
      <FormActions status={saved ? "Saved; queued facts steps move to it" : undefined}>
        <Button type="submit">Save facts model</Button>
      </FormActions>
    </Form>
  );
}

const MOVED_REMOTE =
  "Saved; queued remote facts steps move to it, or end when no worker offered it within the last day";
const ENDED_REMOTE = "Saved; queued remote facts steps end";

function FactsRemoteFields({
  initial,
  onUnsavedChange,
}: {
  initial: ResolvedLlmSettings;
  onUnsavedChange?: UnsavedReporter;
}) {
  const client = useClient();
  const queryClient = useQueryClient();
  const [choice, setChoice] = useState<ModelChoiceValue | null>(initial.factsRemote);
  const problems = useProblems(["factsRemote.model"]);
  const [saved, setSaved] = useState<string>();
  const { markSaved } = useUnsaved(choice, onUnsavedChange);

  const save = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return guarded(
      async () => {
        setSaved(undefined);
        const parsed = choice ? FactsRemoteSettingSchema.safeParse(choice) : null;
        const invalid = () =>
          problems.fieldError("factsRemote.model", "That is not a valid model name.");
        if (parsed && !parsed.success) return invalid();
        const res = await client.settings.llm.$put({
          json: { factsRemote: parsed ? parsed.data : null },
        });
        if (!res.ok) {
          const body = res.status === 400 ? ((await res.json()) as LlmRejection) : null;
          if (body?.error === "invalid_model") return invalid();
          if (body?.issues?.length) return problems.issues(body.issues);
          return problems.reject("Could not save the remote facts model.");
        }
        problems.clear();
        setSaved(parsed ? MOVED_REMOTE : ENDED_REMOTE);
        markSaved();
        await queryClient.invalidateQueries({ queryKey: ["settings", "llm"] });
      },
      (msg) => problems.reject(msg),
    );
  };

  return (
    <Form aria-label="Remote facts model setting" onSubmit={save}>
      <ModelSelect
        label="Remote facts model"
        value={choice}
        onChange={setChoice}
        optional
        error={problems.fields["factsRemote.model"]}
      />
      <FormErrors lines={problems.lines} attempt={problems.attempt} />
      <FormActions status={saved}>
        <Button type="submit">Save remote facts model</Button>
      </FormActions>
    </Form>
  );
}

function ResearchFields({
  initial,
  onUnsavedChange,
}: {
  initial: ResolvedLlmSettings;
  onUnsavedChange?: UnsavedReporter;
}) {
  const client = useClient();
  const queryClient = useQueryClient();
  const [choice, setChoice] = useState<ModelChoiceValue | null>(initial.research);
  const problems = useProblems(["research.model"]);
  const [saved, setSaved] = useState<string>();
  const { markSaved } = useUnsaved(choice, onUnsavedChange);

  const save = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return guarded(
      async () => {
        setSaved(undefined);
        const parsed = choice ? ResearchModelSettingSchema.safeParse(choice) : null;
        if (parsed && !parsed.success)
          return problems.fieldError("research.model", "That is not a valid model name.");
        const res = await client.settings.llm.$put({
          json: { research: parsed ? parsed.data : null },
        });
        if (!res.ok) {
          const body = res.status === 400 ? ((await res.json()) as LlmRejection) : null;
          if (body?.error === "invalid_model")
            return problems.fieldError("research.model", "That is not a valid model name.");
          if (body?.issues?.length) return problems.issues(body.issues);
          return problems.reject("Could not save the research model.");
        }
        problems.clear();
        setSaved(parsed ? "Saved" : "Saved; research is off");
        markSaved();
        await queryClient.invalidateQueries({ queryKey: ["settings", "llm"] });
      },
      (msg) => problems.reject(msg),
    );
  };

  return (
    <Form aria-label="Research model setting" onSubmit={save}>
      <ModelSelect
        label="Research model"
        value={choice}
        onChange={setChoice}
        optional
        searchOnly
        help={RESEARCH_RULE}
        error={problems.fields["research.model"]}
      />
      <FormErrors lines={problems.lines} attempt={problems.attempt} />
      <FormActions status={saved}>
        <Button type="submit">Save research model</Button>
      </FormActions>
    </Form>
  );
}

function TraitsFields({
  initial,
  onUnsavedChange,
}: {
  initial: ResolvedLlmSettings;
  onUnsavedChange?: UnsavedReporter;
}) {
  const client = useClient();
  const queryClient = useQueryClient();
  const researchOff = !initial.research;
  const [choice, setChoice] = useState<ModelChoiceValue | null>(initial.traits ?? null);
  const problems = useProblems(["traits"]);
  const [saved, setSaved] = useState<string>();
  const { markSaved } = useUnsaved(choice, onUnsavedChange);

  const save = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return guarded(
      async () => {
        setSaved(undefined);
        const parsed = choice ? TraitsModelSettingSchema.safeParse(choice) : null;
        const invalid = () => problems.fieldError("traits", "That is not a valid model name.");
        if (parsed && !parsed.success) return invalid();
        const res = await client.settings.llm.$put({
          json: { traits: parsed ? parsed.data : null },
        });
        if (!res.ok) {
          const body = res.status === 400 ? ((await res.json()) as LlmRejection) : null;
          if (body?.error === "invalid_model") return invalid();
          if (body?.issues?.length) return problems.issues(body.issues);
          return problems.reject("Could not save the traits model.");
        }
        problems.clear();
        setSaved("Saved");
        markSaved();
        await queryClient.invalidateQueries({ queryKey: ["settings", "llm"] });
      },
      (msg) => problems.reject(msg),
    );
  };

  return (
    <Form aria-label="Traits model setting" onSubmit={save}>
      <ModelSelect
        label="Traits model"
        value={researchOff ? null : choice}
        onChange={setChoice}
        optional
        emptyLabel={researchOff ? "None" : "Same as research"}
        disabled={researchOff}
        help={TRAITS_RULE}
        error={problems.fields.traits}
      />
      <FormErrors lines={problems.lines} attempt={problems.attempt} />
      <FormActions status={saved}>
        <Button type="submit" disabled={researchOff}>
          Save traits model
        </Button>
      </FormActions>
    </Form>
  );
}
