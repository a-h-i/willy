import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  FRAGMENT_MAX_CHARS,
  type LlmSettings,
  LlmSettingsSchema,
  type LlmStatus,
} from "@willy/shared";
import { type SubmitEvent, useState } from "react";
import { guarded, unwrap } from "../../api";
import { useClient } from "../../client-context";
import { Button } from "../../ui/button";
import { Field, Form, FormActions, FormErrors, Textarea, TextInput } from "../../ui/field";
import { type FormIssue, useProblems } from "../../ui/form-problems";
import { Section } from "../../ui/section";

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

/** The qualify task's model and guidance fragment. */
export function LlmTaskForm() {
  const client = useClient();
  const llm = useQuery({
    queryKey: ["settings", "llm"],
    queryFn: async () => unwrap<LlmSettings>(await client.settings.llm.$get()),
  });
  const waiting = useWaitingFits();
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
      {llm.data && <LlmTaskFields initial={llm.data} />}
    </Section>
  );
}

function LlmTaskFields({ initial }: { initial: LlmSettings }) {
  const client = useClient();
  const queryClient = useQueryClient();
  const [model, setModel] = useState(initial.qualify.model);
  const [fragment, setFragment] = useState(initial.qualify.fragment);
  const problems = useProblems(["qualify.model", "qualify.fragment"]);
  const [saved, setSaved] = useState(false);

  const save = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return guarded(
      async () => {
        setSaved(false);
        const parsed = LlmSettingsSchema.safeParse({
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
