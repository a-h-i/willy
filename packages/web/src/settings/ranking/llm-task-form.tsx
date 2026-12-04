import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  FactsModelSettingSchema,
  FactsRemoteSettingSchema,
  FRAGMENT_MAX_CHARS,
  LlmSettingsPatchSchema,
  type LlmStatus,
  modelCapability,
  modelRequirement,
  type ResolvedLlmSettings,
} from "@willy/shared";
import { type SubmitEvent, useState } from "react";
import { guarded, unwrap } from "../../api";
import { useClient } from "../../client-context";
import { Button } from "../../ui/button";
import { Field, Form, FormActions, FormErrors, Textarea, TextInput } from "../../ui/field";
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

/** The qualify task's model and guidance fragment, and the facts model. */
export function LlmTaskForm({ markUnsaved }: { markUnsaved?: (form: string) => UnsavedReporter }) {
  const llm = useLlmSettings();
  const waiting = useWaitingFits();
  return (
    <>
      <QualifySection llm={llm} waiting={waiting} onUnsavedChange={markUnsaved?.("qualify")} />
      <Section
        title="Facts model"
        caption="The local model that reads a company's own pages for its team size, headquarters, founding year and leaders."
      >
        {llm.isError && (
          <p role="alert" className="m-0 text-caption text-danger-text">
            Could not load the facts model.
          </p>
        )}
        {llm.data && (
          <FactsModelFields
            key={llm.data.facts.model}
            initial={llm.data}
            onUnsavedChange={markUnsaved?.("facts")}
          />
        )}
      </Section>
      <Section
        title="Remote facts model"
        caption="A Gemini model that also reads a company's search results when a worker has a Gemini key. Leave empty to use only the local model."
      >
        {llm.data && (
          <FactsRemoteFields
            key={llm.data.factsRemote?.model ?? ""}
            initial={llm.data}
            onUnsavedChange={markUnsaved?.("factsRemote")}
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
  const [model, setModel] = useState(initial.qualify.model);
  const [fragment, setFragment] = useState(initial.qualify.fragment);
  const problems = useProblems(["qualify.model", "qualify.fragment"]);
  const [saved, setSaved] = useState(false);
  const { markSaved } = useUnsaved({ model, fragment }, onUnsavedChange);

  const save = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return guarded(
      async () => {
        setSaved(false);
        const parsed = LlmSettingsPatchSchema.safeParse({
          qualify: { provider: "ollama", model: model.trim(), fragment },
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
      <p className="m-0 text-caption text-ink-muted">Provider: ollama</p>
      <Field label="Model" error={problems.fields["qualify.model"]}>
        <TextInput value={model} onChange={(e) => setModel(e.target.value)} />
      </Field>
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
  const [model, setModel] = useState(initial.facts.model);
  const problems = useProblems(["facts.model"]);
  const [saved, setSaved] = useState(false);
  const { markSaved } = useUnsaved(model, onUnsavedChange);

  const save = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return guarded(
      async () => {
        setSaved(false);
        const parsed = FactsModelSettingSchema.safeParse({
          provider: "ollama",
          model: model.trim(),
        });
        if (!parsed.success) {
          return problems.issues(
            parsed.error.issues.map((i) => ({ ...i, path: ["facts", ...i.path] })),
          );
        }
        if (modelCapability(parsed.data.provider, parsed.data.model) === null)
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
      <p className="m-0 text-caption text-ink-muted">Provider: ollama</p>
      <Field label="Facts model" error={problems.fields["facts.model"]}>
        <TextInput value={model} onChange={(e) => setModel(e.target.value)} />
      </Field>
      <FormErrors lines={problems.lines} attempt={problems.attempt} />
      <FormActions status={saved ? "Saved; queued facts steps move to it" : undefined}>
        <Button type="submit">Save facts model</Button>
      </FormActions>
    </Form>
  );
}

const MOVED_REMOTE =
  "Saved; queued remote facts steps move to it, or end when no worker offered it today";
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
  const [model, setModel] = useState(initial.factsRemote?.model ?? "");
  const problems = useProblems(["factsRemote.model"]);
  const [saved, setSaved] = useState<string>();
  const { markSaved } = useUnsaved(model, onUnsavedChange);

  const save = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return guarded(
      async () => {
        setSaved(undefined);
        const name = model.trim();
        const parsed = name
          ? FactsRemoteSettingSchema.safeParse({ provider: "gemini", model: name })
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
      <p className="m-0 text-caption text-ink-muted">Provider: gemini</p>
      <Field label="Remote facts model" error={problems.fields["factsRemote.model"]}>
        <TextInput value={model} onChange={(e) => setModel(e.target.value)} />
      </Field>
      <FormErrors lines={problems.lines} attempt={problems.attempt} />
      <FormActions status={saved}>
        <Button type="submit">Save remote facts model</Button>
      </FormActions>
    </Form>
  );
}
