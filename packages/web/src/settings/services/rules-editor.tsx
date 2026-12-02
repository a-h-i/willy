import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type CompanyList,
  type Rule,
  type Service,
  type ServiceEvaluationView,
  type ServiceRequalifyResult,
  ServiceSchema,
} from "@willy/shared";
import { checkExpression } from "@willy/shared/cel";
import { type ReactNode, type SubmitEvent, useEffect, useId, useRef, useState } from "react";
import { guarded, unwrap } from "../../api";
import { useClient } from "../../client-context";
import { Button } from "../../ui/button";
import {
  Field,
  Form,
  FormActions,
  FormErrors,
  NumberInput,
  Select,
  TextInput,
} from "../../ui/field";
import { type FormIssue, useProblems } from "../../ui/form-problems";
import {
  type Draft,
  EXAMPLE_FACT,
  EXAMPLE_SIGNAL,
  expressionOf,
  newId,
  RULE_ERROR_KEYS,
  RuleCard,
} from "./rule-fields";
import { RuleHelp } from "./rule-help";

const FIX_FIRST = "Fix the rules before testing.";

const requalifyLine = ({ queued, skipped }: ServiceRequalifyResult) => {
  const running = skipped.find((s) => s.reason === "running")?.count ?? 0;
  return `${queued} queued; ${running} already being qualified`;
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
            {m.label} {m.disqualify ? "disqualifies" : `+${m.points}`}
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

/** Edits a service's rules and LLM threshold in place, then tests them against a company and re-qualifies leads. */
export function RulesEditor({ service, onClose }: { service: Service; onClose: () => void }) {
  const client = useClient();
  const queryClient = useQueryClient();
  const [rules, setRules] = useState<Rule[]>(service.rules);
  const [threshold, setThreshold] = useState(String(service.llmThreshold));
  const [saved, setSaved] = useState(false);
  const [baseline, setBaseline] = useState({
    rules: service.rules,
    threshold: String(service.llmThreshold),
  });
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

  const root = useRef<HTMLDivElement>(null);
  const addRule = useRef<HTMLButtonElement>(null);
  const focusAfterRemove = useRef<number | null>(null);
  useEffect(() => {
    const index = focusAfterRemove.current;
    if (index === null) return;
    focusAfterRemove.current = null;
    const next = root.current?.querySelectorAll("fieldset")[index];
    (next?.querySelector<HTMLElement>("select, input, textarea") ?? addRule.current)?.focus();
  });

  const dirty =
    JSON.stringify(rules) !== JSON.stringify(baseline.rules) || threshold !== baseline.threshold;

  const companies = useQuery({
    queryKey: ["companies", "picker", companyQuery],
    queryFn: async () =>
      unwrap<CompanyList>(
        await client.companies.$get({ query: companyQuery ? { q: companyQuery } : {} }),
      ),
  });

  function validate() {
    setSaved(false);
    const parsed = ServiceSchema.safeParse({
      ...service,
      rules,
      llmThreshold: threshold.trim() === "" ? Number.NaN : Number(threshold),
    });
    if (!parsed.success) {
      problems.issues(parsed.error.issues);
      return null;
    }
    if (rules.some((r) => !checkExpression(r.kind, expressionOf(r)).ok)) {
      problems.reject("Fix the rule expressions first.");
      return null;
    }
    problems.clear();
    return parsed.data;
  }

  const save = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return guarded(
      async () => {
        const next = validate();
        if (!next) return;
        const res = await client.services[":slug"].$put({
          param: { slug: service.slug },
          json: next,
        });
        if (!res.ok) {
          const issues = await issuesOf(res);
          return issues.length > 0
            ? problems.issues(issues)
            : problems.reject("Could not save the rules.");
        }
        setSaved(true);
        setBaseline({ rules, threshold: String(next.llmThreshold) });
        await queryClient.invalidateQueries({ queryKey: ["services"] });
      },
      (msg) => problems.reject(msg),
    );
  };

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
    setRules((cur) => [...cur, { ...rule, id: newId(cur) } as Rule]);
  };
  const replace = (index: number, rule: Rule) =>
    setRules((cur) => cur.map((r, i) => (i === index ? rule : r)));
  const errorsOf = (index: number) =>
    Object.fromEntries(
      RULE_ERROR_KEYS.flatMap((k) => {
        const message = problems.fields[`rules.${index}.${k}`];
        return message ? [[k, message]] : [];
      }),
    );

  return (
    <div ref={root} className="flex max-w-[560px] flex-col gap-6">
      <Form aria-label={`Rules for ${service.name}`} onSubmit={save}>
        <RuleHelp />
        <Field label="LLM threshold" error={problems.fields.llmThreshold}>
          <NumberInput value={threshold} onChange={(e) => setThreshold(e.target.value)} />
        </Field>
        {rules.map((rule, i) => (
          <RuleCard
            key={rule.id}
            rule={rule}
            position={i + 1}
            errors={errorsOf(i)}
            onChange={(next) => replace(i, next)}
            onRemove={() => {
              problems.clear();
              focusAfterRemove.current = i;
              setRules((cur) => cur.filter((_, j) => j !== i));
            }}
          />
        ))}
        <div className="flex flex-wrap gap-2">
          <Button
            ref={addRule}
            onClick={() => add({ kind: "fact", label: "", expr: "", effect: { points: 10 } })}
          >
            Add rule
          </Button>
          <Button onClick={() => add(EXAMPLE_SIGNAL)}>Insert example signal rule</Button>
          <Button onClick={() => add(EXAMPLE_FACT)}>Insert example fact rule</Button>
        </div>
        <FormErrors lines={problems.lines} attempt={problems.attempt} />
        <FormActions status={saved ? "Saved" : ""}>
          <Button type="submit">Save</Button>
          <Button onClick={onClose}>Close</Button>
        </FormActions>
      </Form>

      <Block title="Test against a company">
        <Field label="Find company">
          <TextInput value={companyQuery} onChange={(e) => setCompanyQuery(e.target.value)} />
        </Field>
        <Field label="Company">
          <Select value={companyId} onChange={(e) => setCompanyId(e.target.value)}>
            <option value="">Choose…</option>
            {companies.data?.items.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name} ({c.domain})
              </option>
            ))}
          </Select>
        </Field>
        <div className="flex flex-wrap items-center gap-3">
          <Button disabled={companyId === ""} onClick={runPreview}>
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
          <Button disabled={dirty} onClick={requalify}>
            Re-qualify affected leads
          </Button>
          {dirty && <span className="text-caption text-ink-muted">Save the rules first</span>}
        </div>
        <FormErrors lines={requalifyError ? [requalifyError] : []} />
        <p role="status" className="m-0 text-caption text-ink-muted empty:hidden">
          {requalified}
        </p>
      </Block>
    </div>
  );
}
