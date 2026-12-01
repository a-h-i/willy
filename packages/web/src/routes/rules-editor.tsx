import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type CompanyList,
  EnrichStepSchema,
  type FactRule,
  type Rule,
  type Service,
  type ServiceEvaluationView,
  type ServiceRequalifyResult,
  ServiceSchema,
  type SignalRule,
} from "@willy/shared";
import { checkExpression, RULE_FIELDS } from "@willy/shared/cel";
import { type FormEvent, useState } from "react";
import { guarded, uniq, unwrap } from "../api";
import { useClient } from "../client-context";

type Issue = { path: (string | number)[]; message: string };
type RuleIssue = { field: string; message: string };
type Test = SignalRule["test"];
type Draft<R> = R extends unknown ? Omit<R, "id"> : never;

const EXAMPLE_SIGNAL: Draft<SignalRule> = {
  kind: "signal",
  label: "Strong signal seen within 90 days",
  filter: 's.strength == "strong" && s.ageDays <= 90',
  test: { op: "exists" },
  effect: { points: 20 },
};
const EXAMPLE_FACT: Draft<FactRule> = {
  kind: "fact",
  label: "Small team in Europe",
  expr: 'company.teamSize <= 50 && company.region == "europe"',
  effect: { points: 15 },
};

const newId = (rules: Rule[]) => {
  let n = rules.length + 1;
  while (rules.some((r) => r.id === `rule-${n}`)) n++;
  return `rule-${n}`;
};

const expressionOf = (rule: Rule) => (rule.kind === "signal" ? rule.filter : rule.expr);
const expressionField = (rule: Rule) => (rule.kind === "signal" ? "filter" : "expr");

function withKind(rule: Rule, kind: Rule["kind"]): Rule {
  if (rule.kind === kind) return rule;
  const base = { id: rule.id, label: rule.label, effect: rule.effect };
  return kind === "signal"
    ? { ...base, kind, filter: "", test: { op: "exists" } }
    : { ...base, kind, expr: "" };
}

function withTest(rule: Rule, op: Test["op"]): Rule {
  if (rule.kind !== "signal") return rule;
  const test: Test = op === "exists" ? { op } : op === "missing" ? { op, steps: [] } : { op, n: 2 };
  return { ...rule, test };
}

function groupIssues(issues: Issue[]): { byRule: Record<number, RuleIssue[]>; general: string[] } {
  const byRule: Record<number, RuleIssue[]> = {};
  const general: string[] = [];
  for (const { path, message } of issues) {
    const [head, index, ...rest] = path;
    if (head === "rules" && typeof index === "number") {
      byRule[index] = [...(byRule[index] ?? []), { field: rest.join("."), message }];
    } else {
      general.push(`${path.join(".")}: ${message}`);
    }
  }
  return { byRule, general };
}

const requalifyLine = ({ queued, skipped }: ServiceRequalifyResult) => {
  const count = (reason: string) => skipped.find((s) => s.reason === reason)?.count ?? 0;
  return `${queued} queued; ${count("running")} already being qualified; ${count("no_model")} skipped — no worker has the model`;
};

function RuleHelp() {
  return (
    <aside className="help">
      <p>
        A comparison on a missing company fact is false, and so is its negation. Only an{" "}
        <code>||</code> that is true anyway, or <code>!has(company.teamSize)</code>, matches a
        missing fact; use <code>!has(...)</code> to target an unknown size.
      </p>
      <p>
        A signal rule is a filter over one signal <code>s</code> plus a test: it exists, it is
        missing (needs the named steps to have run), or at least n signals match.
      </p>
      <p>
        Fact: <code>{EXAMPLE_FACT.expr}</code>
        <br />
        Unknown size: <code>!has(company.teamSize)</code>
        <br />
        Signal filter: <code>{EXAMPLE_SIGNAL.filter}</code>
      </p>
      <h4>Fields</h4>
      <ul>
        {[...RULE_FIELDS.company, ...RULE_FIELDS.signal].map((f) => (
          <li key={f.name}>
            <code>{f.name}</code> {f.type}
          </li>
        ))}
      </ul>
    </aside>
  );
}

function RuleFields({
  rule,
  position,
  issues,
  onChange,
  onRemove,
}: {
  rule: Rule;
  position: number;
  issues: RuleIssue[];
  onChange: (rule: Rule) => void;
  onRemove: () => void;
}) {
  const text = expressionOf(rule);
  const check = text.trim() === "" ? null : checkExpression(rule.kind, text);
  const expressionLines = uniq([
    ...(check && !check.ok ? [check.message] : []),
    ...issues.filter((i) => i.field === expressionField(rule)).map((i) => i.message),
  ]);
  const otherLines = issues
    .filter((i) => i.field !== expressionField(rule))
    .map((i) => `${i.field}: ${i.message}`);
  const points = "points" in rule.effect ? rule.effect.points : null;

  return (
    <fieldset className="rule" aria-label={`Rule ${position}`}>
      <legend>Rule {position}</legend>
      <label>
        Kind
        <select
          value={rule.kind}
          onChange={(e) => onChange(withKind(rule, e.target.value as Rule["kind"]))}
        >
          <option value="fact">fact</option>
          <option value="signal">signal</option>
        </select>
      </label>
      <label>
        Label
        <input value={rule.label} onChange={(e) => onChange({ ...rule, label: e.target.value })} />
      </label>
      <label>
        Expression
        <textarea
          value={text}
          onChange={(e) =>
            onChange(
              rule.kind === "signal"
                ? { ...rule, filter: e.target.value }
                : { ...rule, expr: e.target.value },
            )
          }
        />
      </label>
      {expressionLines.map((line) => (
        <p key={line} className="field-error">
          {line}
        </p>
      ))}
      {rule.kind === "signal" && (
        <>
          <label>
            Test
            <select
              value={rule.test.op}
              onChange={(e) => onChange(withTest(rule, e.target.value as Test["op"]))}
            >
              <option value="exists">exists</option>
              <option value="missing">missing</option>
              <option value="atLeast">at least n</option>
            </select>
          </label>
          {rule.test.op === "missing" && (
            <label>
              Steps
              <select
                multiple
                value={rule.test.steps}
                onChange={(e) =>
                  onChange({
                    ...rule,
                    test: {
                      op: "missing",
                      steps: Array.from(e.target.selectedOptions, (o) =>
                        EnrichStepSchema.parse(o.value),
                      ),
                    },
                  })
                }
              >
                {EnrichStepSchema.options.map((step) => (
                  <option key={step} value={step}>
                    {step}
                  </option>
                ))}
              </select>
            </label>
          )}
          {rule.test.op === "atLeast" && (
            <label>
              Count
              <input
                type="number"
                value={rule.test.n}
                onChange={(e) =>
                  onChange({ ...rule, test: { op: "atLeast", n: Number(e.target.value) } })
                }
              />
            </label>
          )}
        </>
      )}
      <label>
        Effect
        <select
          value={points === null ? "disqualify" : "points"}
          onChange={(e) =>
            onChange({
              ...rule,
              effect: e.target.value === "points" ? { points: 10 } : { disqualify: true },
            })
          }
        >
          <option value="points">points</option>
          <option value="disqualify">disqualify</option>
        </select>
      </label>
      {points !== null && (
        <label>
          Points
          <input
            type="number"
            value={Number.isNaN(points) ? "" : points}
            onChange={(e) => onChange({ ...rule, effect: { points: Number(e.target.value) } })}
          />
        </label>
      )}
      {otherLines.map((line) => (
        <p key={line} className="field-error">
          {line}
        </p>
      ))}
      <button type="button" aria-label={`Remove rule ${position}`} onClick={onRemove}>
        Remove
      </button>
    </fieldset>
  );
}

function PreviewResult({ result }: { result: ServiceEvaluationView }) {
  return (
    <div className="preview">
      <p>
        Score {result.score} of {result.threshold}:{" "}
        {result.disqualified ? "disqualified" : result.passed ? "passes" : "does not pass"}
      </p>
      <ul>
        {result.matches.map((m) => (
          <li key={m.ruleId}>
            {m.label} {m.disqualify ? "disqualifies" : `+${m.points}`}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function RulesEditor({ service, onClose }: { service: Service; onClose: () => void }) {
  const client = useClient();
  const queryClient = useQueryClient();
  const [rules, setRules] = useState<Rule[]>(service.rules);
  const [threshold, setThreshold] = useState(String(service.llmThreshold));
  const [issues, setIssues] = useState<Record<number, RuleIssue[]>>({});
  const [errors, setErrors] = useState<string[]>([]);
  const [saved, setSaved] = useState(false);
  const [baseline, setBaseline] = useState({
    rules: service.rules,
    threshold: String(service.llmThreshold),
  });
  const [companyQuery, setCompanyQuery] = useState("");
  const [companyId, setCompanyId] = useState("");
  const [preview, setPreview] = useState<ServiceEvaluationView | null>(null);
  const [requalified, setRequalified] = useState<string | null>(null);

  const dirty =
    JSON.stringify(rules) !== JSON.stringify(baseline.rules) || threshold !== baseline.threshold;

  const companies = useQuery({
    queryKey: ["companies", "picker", companyQuery],
    queryFn: async () =>
      unwrap<CompanyList>(
        await client.companies.$get({ query: companyQuery ? { q: companyQuery } : {} }),
      ),
  });

  const fail = (found: Issue[], general: string[] = []) => {
    const grouped = groupIssues(found);
    setIssues(grouped.byRule);
    setErrors([...general, ...grouped.general]);
  };

  function validate() {
    setSaved(false);
    const candidate = {
      ...service,
      rules,
      llmThreshold: threshold.trim() === "" ? Number.NaN : Number(threshold),
    };
    const parsed = ServiceSchema.safeParse(candidate);
    if (!parsed.success) {
      fail(
        parsed.error.issues.map((i) => ({
          path: i.path as (string | number)[],
          message: i.message,
        })),
      );
      return null;
    }
    const failing = rules.some((r) => !checkExpression(r.kind, expressionOf(r)).ok);
    if (failing) {
      fail([], ["Fix the rule expressions first."]);
      return null;
    }
    fail([]);
    return parsed.data;
  }

  async function reject(res: { status: number; json(): Promise<unknown> }, fallback: string) {
    if (res.status === 400) {
      const body = (await res.json()) as { issues?: Issue[] };
      if (body.issues?.length) return fail(body.issues);
    }
    fail([], [fallback]);
  }

  const save = (e: FormEvent) => {
    e.preventDefault();
    return guarded(
      async () => {
        const next = validate();
        if (!next) return;
        const res = await client.services[":slug"].$put({
          param: { slug: service.slug },
          json: next,
        });
        if (!res.ok) return reject(res, "Could not save the rules.");
        setSaved(true);
        setBaseline({ rules, threshold: String(next.llmThreshold) });
        await queryClient.invalidateQueries({ queryKey: ["services"] });
      },
      (msg) => setErrors([msg]),
    );
  };

  const runPreview = () =>
    guarded(
      async () => {
        const next = validate();
        if (!next) return;
        const res = await client.services[":slug"].rules.preview.$post({
          param: { slug: service.slug },
          json: { rules: next.rules, llmThreshold: next.llmThreshold, companyId },
        });
        if (!res.ok) return reject(res, "Could not preview the rules.");
        setPreview((await res.json()) as ServiceEvaluationView);
      },
      (msg) => setErrors([msg]),
    );

  const requalify = () =>
    guarded(
      async () => {
        const res = await client.services[":slug"].requalify.$post({
          param: { slug: service.slug },
        });
        if (!res.ok) return setErrors(["Could not re-qualify the leads."]);
        setRequalified(requalifyLine((await res.json()) as ServiceRequalifyResult));
      },
      (msg) => setErrors([msg]),
    );

  const add = (rule: Draft<Rule>) =>
    setRules((cur) => [...cur, { ...rule, id: newId(cur) } as Rule]);
  const replace = (index: number, rule: Rule) =>
    setRules((cur) => cur.map((r, i) => (i === index ? rule : r)));

  return (
    <form
      className="form rules-editor"
      noValidate
      aria-label={`Rules ${service.slug}`}
      onSubmit={save}
    >
      <h3>Rules for {service.name}</h3>
      <RuleHelp />
      <label>
        LLM threshold
        <input type="number" value={threshold} onChange={(e) => setThreshold(e.target.value)} />
      </label>
      {rules.map((rule, i) => (
        <RuleFields
          key={rule.id}
          rule={rule}
          position={i + 1}
          issues={issues[i] ?? []}
          onChange={(next) => replace(i, next)}
          onRemove={() => setRules((cur) => cur.filter((_, j) => j !== i))}
        />
      ))}
      <div className="row">
        <button
          type="button"
          onClick={() => add({ kind: "fact", label: "", expr: "", effect: { points: 10 } })}
        >
          Add rule
        </button>
        <button type="button" onClick={() => add(EXAMPLE_SIGNAL)}>
          Insert example signal rule
        </button>
        <button type="button" onClick={() => add(EXAMPLE_FACT)}>
          Insert example fact rule
        </button>
      </div>
      {errors.map((msg) => (
        <p key={msg} className="field-error">
          {msg}
        </p>
      ))}
      <div className="row">
        <button type="submit">Save</button>
        <button type="button" onClick={onClose}>
          Close
        </button>
        {saved && <span className="notice">Saved</span>}
      </div>

      <h4>Test against a company</h4>
      <div className="row">
        <label>
          Find company
          <input value={companyQuery} onChange={(e) => setCompanyQuery(e.target.value)} />
        </label>
        <label>
          Company
          <select value={companyId} onChange={(e) => setCompanyId(e.target.value)}>
            <option value="">Choose…</option>
            {companies.data?.items.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name} ({c.domain})
              </option>
            ))}
          </select>
        </label>
        <button type="button" disabled={companyId === ""} onClick={runPreview}>
          Test against company
        </button>
      </div>
      {preview && <PreviewResult result={preview} />}

      <h4>Saved rules on existing leads</h4>
      <div className="row">
        <button type="button" disabled={dirty} onClick={requalify}>
          Re-qualify affected leads
        </button>
        {dirty && <span className="muted">Save the rules first</span>}
        {requalified && <span className="notice">{requalified}</span>}
      </div>
    </form>
  );
}
