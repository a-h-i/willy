import * as Collapsible from "@radix-ui/react-collapsible";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type CompanyList,
  type Rule,
  type ServiceEvaluationView,
  ServicePatchSchema,
  type ServiceRequalifyResult,
  type ServiceView,
} from "@willy/shared";
import { checkRules } from "@willy/shared/cel";
import { type ReactNode, type SubmitEvent, useEffect, useId, useRef, useState } from "react";
import { type ChangedSince, editConflict, guarded, unwrap } from "../../api";
import { useClient } from "../../client-context";
import { Button } from "../../ui/button";
import {
  Field,
  FieldGrid,
  Form,
  FormErrors,
  NumberInput,
  ReadField,
  Select,
  TextInput,
} from "../../ui/field";
import { type FormIssue, useProblems } from "../../ui/form-problems";
import { ChangedSinceNotice, editedFields, useReloadService } from "./changed-since";
import { EditBar, useEditFocus, useFocusFirstField } from "./edit-bar";
import {
  type Draft,
  EXAMPLE_FACT,
  EXAMPLE_SIGNAL,
  newId,
  RULE_ERROR_KEYS,
  RuleCard,
  type RulesDraft,
  rulesDirty,
  toRulesDraft,
  useIndustryKeys,
} from "./rule-fields";
import { RuleHelp } from "./rule-help";

const FIX_FIRST = "Fix the rules before testing.";

const requalifyLine = ({ queued, skipped }: ServiceRequalifyResult) => {
  const count = (reason: ServiceRequalifyResult["skipped"][number]["reason"]) =>
    skipped.find((s) => s.reason === reason)?.count ?? 0;
  const line = `${queued} queued; ${count("running")} already being qualified`;
  const waiting = count("waiting_for_facts");
  return waiting > 0 ? `${line}; ${waiting} waiting for facts` : line;
};

async function issuesOf(res: { status: number; json(): Promise<unknown> }): Promise<FormIssue[]> {
  if (res.status !== 400) return [];
  return ((await res.json()) as { issues?: FormIssue[] }).issues ?? [];
}

function PreviewResult({ result }: { result: ServiceEvaluationView }) {
  return (
    <div className="flex flex-col gap-2 text-body">
      <p className="m-0">
        Score {result.score} of {result.threshold}:{" "}
        {result.disqualified ? "disqualified" : result.passed ? "passes" : "does not pass"}
      </p>
      <ul className="m-0 flex list-none flex-col gap-1 p-0 text-caption text-ink-muted">
        {result.matches.map((m) => (
          <li key={m.ruleId}>
            {m.label}{" "}
            {m.disqualify ? "disqualifies" : m.rank != null ? `rank ×${m.rank}` : `+${m.points}`}
          </li>
        ))}
      </ul>
    </div>
  );
}

function Block({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section
      aria-labelledby={id}
      className="flex flex-col gap-3 rounded-[var(--field-radius,var(--radius-md))] bg-sunken p-4"
    >
      <h4 id={id} className="m-0 text-label text-ink">
        {title}
      </h4>
      {children}
    </section>
  );
}

/** The Rules tab: threshold and rules read-only until Edit, with the rule test and re-qualify in a collapsed section. */
export function RulesEditor({
  service,
  draft,
  setDraft,
  onDelete,
  onToggleActive,
}: {
  service: ServiceView;
  draft: RulesDraft | null;
  setDraft: (draft: RulesDraft | null) => void;
  onDelete: () => void;
  onToggleActive: (active: boolean) => void;
}) {
  const client = useClient();
  const queryClient = useQueryClient();
  const industries = useIndustryKeys();
  const editing = draft !== null;
  const rules = draft?.rules ?? service.rules;
  const threshold = draft?.threshold ?? String(service.llmThreshold);
  const [saved, setSaved] = useState(false);
  const [changed, setChanged] = useState<ChangedSince | null>(null);
  const reloadService = useReloadService();
  const [companyQuery, setCompanyQuery] = useState("");
  const [companyId, setCompanyId] = useState("");
  const [preview, setPreview] = useState<ServiceEvaluationView | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [requalified, setRequalified] = useState<string | null>(null);
  const [requalifyError, setRequalifyError] = useState<string | null>(null);
  const problems = useProblems([
    "llmThreshold",
    ...rules.flatMap((_, i) => RULE_ERROR_KEYS.map((k) => `rules.${i}.${k}`)),
  ]);

  const root = useEditFocus(editing);
  const focusFirstField = useFocusFirstField(root);
  const addRule = useRef<HTMLButtonElement>(null);
  const focusAfterRemove = useRef<number | null>(null);
  useEffect(() => {
    const index = focusAfterRemove.current;
    if (index === null) return;
    focusAfterRemove.current = null;
    const next = root.current?.querySelectorAll("fieldset")[index];
    (next?.querySelector<HTMLElement>("select, input, textarea") ?? addRule.current)?.focus();
  });

  const dirty = rulesDirty(service, draft);

  const companies = useQuery({
    queryKey: ["companies", "picker", companyQuery],
    queryFn: async () =>
      unwrap<CompanyList>(
        await client.companies.$get({ query: companyQuery ? { q: companyQuery } : {} }),
      ),
  });

  const update = (change: Partial<RulesDraft>) => draft && setDraft({ ...draft, ...change });

  function validate() {
    const parsed = ServicePatchSchema.safeParse({
      rules,
      llmThreshold: threshold.trim() === "" ? Number.NaN : Number(threshold),
      basedOn: (draft?.from ?? service).updatedAt,
    });
    if (!parsed.success) {
      problems.issues(parsed.error.issues);
      return null;
    }
    if (checkRules(rules, industries).length > 0) {
      problems.reject("Fix the rules first.");
      return null;
    }
    problems.clear();
    return {
      rules: parsed.data.rules ?? rules,
      llmThreshold: parsed.data.llmThreshold ?? Number(threshold),
    };
  }

  const save = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!draft) return;
    return guarded(
      async () => {
        const next = validate();
        if (!next) return;
        const res = await client.services[":slug"].$patch({
          param: { slug: service.slug },
          json: {
            rules: next.rules,
            llmThreshold: next.llmThreshold,
            basedOn: draft.from.updatedAt,
          },
        });
        const conflict = await editConflict(res);
        if (conflict && "changedSince" in conflict) {
          problems.clear();
          return setChanged(conflict.changedSince);
        }
        if (!res.ok) {
          const issues = await issuesOf(res);
          return issues.length > 0
            ? problems.issues(issues)
            : problems.reject("Could not save the rules.");
        }
        await queryClient.invalidateQueries({ queryKey: ["services"] });
        setChanged(null);
        setDraft(null);
        setSaved(true);
      },
      (msg) => problems.reject(msg),
    );
  };

  const reload = () =>
    guarded(
      async () => {
        const fresh = await reloadService(service.slug);
        if (!fresh || !draft) return problems.reject("Could not reload the rules.");
        const loaded = { rules: draft.from.rules, threshold: String(draft.from.llmThreshold) };
        const edited = editedFields({ rules: draft.rules, threshold: draft.threshold }, loaded);
        setDraft({ ...toRulesDraft(fresh), ...edited });
        setChanged(null);
        focusFirstField();
      },
      (msg) => problems.reject(msg),
    );

  const runPreview = () =>
    guarded(async () => {
      setTestError(null);
      const next = validate();
      if (!next) return setTestError(FIX_FIRST);
      const res = await client.services[":slug"].rules.preview.$post({
        param: { slug: service.slug },
        json: { rules: next.rules, llmThreshold: next.llmThreshold, companyId },
      });
      if (!res.ok) {
        const issues = await issuesOf(res);
        if (issues.length === 0) return setTestError("Could not preview the rules.");
        problems.issues(issues);
        return setTestError(FIX_FIRST);
      }
      setPreview((await res.json()) as ServiceEvaluationView);
    }, setTestError);

  const requalify = () =>
    guarded(async () => {
      setRequalifyError(null);
      const res = await client.services[":slug"].requalify.$post({
        param: { slug: service.slug },
      });
      if (!res.ok) return setRequalifyError("Could not re-qualify the leads.");
      setRequalified(requalifyLine((await res.json()) as ServiceRequalifyResult));
    }, setRequalifyError);

  const add = (rule: Draft<Rule>) => {
    problems.clear();
    update({ rules: [...rules, { ...rule, id: newId(rules) } as Rule] });
  };
  const replace = (index: number, rule: Rule) =>
    update({ rules: rules.map((r, i) => (i === index ? rule : r)) });
  const errorsOf = (index: number) =>
    Object.fromEntries(
      RULE_ERROR_KEYS.flatMap((k) => {
        const message = problems.fields[`rules.${index}.${k}`];
        return message ? [[k, message]] : [];
      }),
    );

  return (
    <div ref={root}>
      <Form wide aria-label={`Rules for ${service.name}`} onSubmit={save} className="gap-0">
        <div className="flex flex-col gap-6 p-6">
          <RuleHelp industries={industries} />
          <FieldGrid>
            {editing ? (
              <Field label="LLM threshold" error={problems.fields.llmThreshold}>
                <NumberInput
                  className="font-mono"
                  value={threshold}
                  onChange={(e) => update({ threshold: e.target.value })}
                />
              </Field>
            ) : (
              <ReadField label="LLM threshold" mono>
                {threshold}
              </ReadField>
            )}
          </FieldGrid>
          {rules.map((rule, i) => (
            <RuleCard
              key={rule.id}
              rule={rule}
              position={i + 1}
              errors={errorsOf(i)}
              industries={industries}
              editing={editing}
              onChange={(next) => replace(i, next)}
              onRemove={() => {
                problems.clear();
                focusAfterRemove.current = i;
                update({ rules: rules.filter((_, j) => j !== i) });
              }}
            />
          ))}
          <FormErrors lines={problems.lines} attempt={problems.attempt} />
          {changed && <ChangedSinceNotice changed={changed} onReload={reload} />}
          <TestTool
            companyQuery={companyQuery}
            setCompanyQuery={setCompanyQuery}
            companyId={companyId}
            setCompanyId={setCompanyId}
            companies={companies.data}
            onTest={runPreview}
            testError={testError}
            preview={preview}
            dirty={dirty}
            onRequalify={requalify}
            requalifyError={requalifyError}
            requalified={requalified}
          />
        </div>
        <EditBar
          editing={editing}
          editLabel={`Edit rules of ${service.name}`}
          service={service}
          status={saved && !editing ? "Saved" : ""}
          extra={
            <>
              <Button
                size="sm"
                ref={addRule}
                onClick={() => add({ kind: "fact", label: "", expr: "", effect: { points: 10 } })}
              >
                Add rule
              </Button>
              <Button size="sm" onClick={() => add(EXAMPLE_SIGNAL)}>
                Insert example signal rule
              </Button>
              <Button size="sm" onClick={() => add(EXAMPLE_FACT)}>
                Insert example fact rule
              </Button>
            </>
          }
          onEdit={() => {
            problems.clear();
            setSaved(false);
            setDraft(toRulesDraft(service));
          }}
          onCancel={() => {
            problems.clear();
            setChanged(null);
            setDraft(null);
          }}
          onDelete={onDelete}
          onToggleActive={onToggleActive}
        />
      </Form>
    </div>
  );
}

function TestTool({
  companyQuery,
  setCompanyQuery,
  companyId,
  setCompanyId,
  companies,
  onTest,
  testError,
  preview,
  dirty,
  onRequalify,
  requalifyError,
  requalified,
}: {
  companyQuery: string;
  setCompanyQuery: (q: string) => void;
  companyId: string;
  setCompanyId: (id: string) => void;
  companies: CompanyList | undefined;
  onTest: () => void;
  testError: string | null;
  preview: ServiceEvaluationView | null;
  dirty: boolean;
  onRequalify: () => void;
  requalifyError: string | null;
  requalified: string | null;
}) {
  return (
    <Collapsible.Root className="flex flex-col gap-3">
      <Collapsible.Trigger asChild>
        <Button size="sm" className="self-start">
          Test the rules against a company
        </Button>
      </Collapsible.Trigger>
      <Collapsible.Content className="flex flex-col gap-4">
        <Block title="Test against a company">
          <Field label="Find company">
            <TextInput value={companyQuery} onChange={(e) => setCompanyQuery(e.target.value)} />
          </Field>
          <Field label="Company">
            <Select value={companyId} onChange={(e) => setCompanyId(e.target.value)}>
              <option value="">Choose…</option>
              {companies?.items.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} ({c.domain})
                </option>
              ))}
            </Select>
          </Field>
          <div className="flex flex-wrap items-center gap-3">
            <Button disabled={companyId === ""} onClick={onTest}>
              Test against company
            </Button>
          </div>
          <FormErrors lines={testError ? [testError] : []} />
          <div role="status" className="empty:hidden">
            {preview && <PreviewResult result={preview} />}
          </div>
        </Block>

        <Block title="Saved rules on existing leads">
          <div className="flex flex-wrap items-center gap-3">
            <Button disabled={dirty} onClick={onRequalify}>
              Re-qualify affected leads
            </Button>
            {dirty && <span className="text-caption text-ink-muted">Save the rules first</span>}
          </div>
          <FormErrors lines={requalifyError ? [requalifyError] : []} />
          <p role="status" className="m-0 text-caption text-ink-muted empty:hidden">
            {requalified}
          </p>
        </Block>
      </Collapsible.Content>
    </Collapsible.Root>
  );
}
