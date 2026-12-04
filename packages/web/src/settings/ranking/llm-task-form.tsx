import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  FactsModelSettingSchema,
  FactsRemoteSettingSchema,
  FRAGMENT_MAX_CHARS,
  type LlmProviderName,
  LlmSettingsPatchSchema,
  type LlmStatus,
  modelRequirement,
  type OfferedModel,
  ResearchModelSettingSchema,
  type ResolvedLlmSettings,
} from "@willy/shared";
import { type SubmitEvent, useState } from "react";
import { guarded, unwrap } from "../../api";
import { useClient } from "../../client-context";
import { Button } from "../../ui/button";
import { Field, Form, FormActions, FormErrors, Select, Textarea, TextInput } from "../../ui/field";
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

const OTHER = "\u0000other";

/** The one-sentence hint under a model name; empty when it needs none. */
function modelHint(label: string, offered: boolean, empty: boolean, typed: string, valid: boolean) {
  if (!offered) return "";
  if (empty && typed === "") return `No connected worker offers any ${label} model right now.`;
  return typed !== "" && valid ? `No connected worker offers ${typed}.` : "";
}

/** A provider select and a model select of the names connected workers offer, with a typed name as the way out. */
function ModelChoice({
  label,
  value,
  onChange,
  error,
}: {
  label: string;
  value: ModelChoiceValue;
  onChange: (value: ModelChoiceValue) => void;
  error?: string;
}) {
  const models = useOfferedModels();
  const [otherPicked, setOtherPicked] = useState(false);
  const loaded = models.isSuccess && value.provider !== "gemini";
  const names = (models.data ?? [])
    .filter((m) => m.provider === value.provider)
    .map((m) => m.model);
  const typed = value.model.trim();
  const invalid = typed !== "" && modelRequirement(value.provider, typed) === null;
  const other = otherPicked || (typed !== "" && !names.includes(typed));
  const selectsFromList = loaded && names.length > 0;
  const showsInput = !selectsFromList || other;
  const hint = modelHint(
    PROVIDER_LABELS[value.provider],
    loaded,
    names.length === 0,
    typed,
    !invalid && !names.includes(typed),
  );
  const fieldError = error ?? (invalid ? "That is not a valid model name." : undefined);
  const switchProvider = (provider: LlmProviderName) => {
    const keep =
      !models.isSuccess ||
      (models.data ?? []).some((m) => m.provider === provider && m.model === value.model);
    setOtherPicked(false);
    onChange({ provider, model: keep ? value.model : "" });
  };
  const pick = (choice: string) => {
    setOtherPicked(choice === OTHER);
    onChange({ ...value, model: choice === OTHER ? "" : choice });
  };
  const input = (
    <TextInput
      value={value.model}
      onChange={(e) => {
        if (selectsFromList) setOtherPicked(true);
        onChange({ ...value, model: e.target.value });
      }}
    />
  );
  return (
    <>
      <Field label="Provider">
        <Select
          value={value.provider}
          onChange={(e) => switchProvider(e.target.value as LlmProviderName)}
        >
          {(Object.keys(PROVIDER_LABELS) as LlmProviderName[]).map((p) => (
            <option key={p} value={p}>
              {PROVIDER_LABELS[p]}
            </option>
          ))}
        </Select>
      </Field>
      {selectsFromList ? (
        <>
          <Field label={label} error={showsInput ? undefined : fieldError}>
            <Select value={other ? OTHER : value.model} onChange={(e) => pick(e.target.value)}>
              {value.model === "" && !other && <option value="">Choose a model</option>}
              {names.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
              <option value={OTHER}>Other model…</option>
            </Select>
          </Field>
          {showsInput && (
            <Field label={`${label} name`} help={hint || undefined} error={fieldError}>
              {input}
            </Field>
          )}
        </>
      ) : (
        <Field label={label} help={hint || undefined} error={fieldError}>
          {input}
        </Field>
      )}
    </>
  );
}

/** The qualify task's model and guidance fragment, and the facts model. */
export function LlmTaskForm({ markUnsaved }: { markUnsaved?: (form: string) => UnsavedReporter }) {
  const llm = useLlmSettings();
  const waiting = useWaitingFits();
  return (
    <>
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
        caption="A second model that also reads a company's search results, when a worker offers it. Leave empty to use only the local model."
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
        caption="A searching model that researches a company on the web. Research stays off until you choose one."
      >
        {llm.data && (
          <ResearchFields
            key={`${llm.data.research?.provider ?? ""}:${llm.data.research?.model ?? ""}`}
            initial={llm.data}
            onUnsavedChange={markUnsaved?.("research")}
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
        const { qualify } = parsed.data;
        if (qualify && modelRequirement(qualify.provider, qualify.model) === null)
          return problems.fieldError("qualify.model", "That is not a valid model name.");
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
      <ModelChoice
        label="Model"
        value={choice}
        onChange={setChoice}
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
        if (modelRequirement(parsed.data.provider, parsed.data.model) === null)
          return problems.fieldError("facts.model", "That is not a valid model name.");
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
      <ModelChoice
        label="Facts model"
        value={choice}
        onChange={setChoice}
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
  const [choice, setChoice] = useState<ModelChoiceValue>({
    provider: initial.factsRemote?.provider ?? "gemini",
    model: initial.factsRemote?.model ?? "",
  });
  const problems = useProblems(["factsRemote.model"]);
  const [saved, setSaved] = useState<string>();
  const { markSaved } = useUnsaved(choice, onUnsavedChange);

  const save = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return guarded(
      async () => {
        setSaved(undefined);
        const name = choice.model.trim();
        const parsed = name
          ? FactsRemoteSettingSchema.safeParse({ provider: choice.provider, model: name })
          : null;
        const invalid = () =>
          problems.fieldError("factsRemote.model", "That is not a valid model name.");
        if (parsed && !parsed.success) return invalid();
        if (parsed && modelRequirement(parsed.data.provider, parsed.data.model) === null)
          return invalid();
        const res = await client.settings.llm.$put({
          json: { factsRemote: parsed ? parsed.data : null },
        });
        if (!res.ok) {
          const body = res.status === 400 ? ((await res.json()) as LlmRejection) : null;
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
      <ModelChoice
        label="Remote facts model"
        value={choice}
        onChange={setChoice}
        error={problems.fields["factsRemote.model"]}
      />
      <FormErrors lines={problems.lines} attempt={problems.attempt} />
      <FormActions status={saved}>
        <Button type="submit">Save remote facts model</Button>
      </FormActions>
    </Form>
  );
}

const RESEARCH_OFF = "";

const researchKey = (m: ModelChoiceValue) => `${m.provider}${OTHER}${m.model}`;

function ResearchFields({
  initial,
  onUnsavedChange,
}: {
  initial: ResolvedLlmSettings;
  onUnsavedChange?: UnsavedReporter;
}) {
  const client = useClient();
  const queryClient = useQueryClient();
  const models = useOfferedModels();
  const current = initial.research;
  const [picked, setPicked] = useState(current ? researchKey(current) : RESEARCH_OFF);
  const problems = useProblems(["research.model"]);
  const [saved, setSaved] = useState<string>();
  const { markSaved } = useUnsaved(picked, onUnsavedChange);

  const searching = (models.data ?? []).filter((m) => m.search);
  const options: ModelChoiceValue[] = searching.map((m) => ({
    provider: m.provider,
    model: m.model,
  }));
  if (current && !options.some((o) => researchKey(o) === researchKey(current)))
    options.push(current);

  const save = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return guarded(
      async () => {
        setSaved(undefined);
        const choice = options.find((o) => researchKey(o) === picked);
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
      <Field label="Research model" error={problems.fields["research.model"]}>
        <Select value={picked} onChange={(e) => setPicked(e.target.value)}>
          <option value={RESEARCH_OFF}>None (research off)</option>
          {options.map((o) => (
            <option key={researchKey(o)} value={researchKey(o)}>
              {o.model}
            </option>
          ))}
        </Select>
      </Field>
      <FormErrors lines={problems.lines} attempt={problems.attempt} />
      <FormActions status={saved}>
        <Button type="submit">Save research model</Button>
      </FormActions>
    </Form>
  );
}
