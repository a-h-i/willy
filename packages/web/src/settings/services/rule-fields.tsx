import { EnrichStepSchema, type FactRule, type Rule, type SignalRule } from "@willy/shared";
import { checkExpression } from "@willy/shared/cel";
import { uniq } from "../../api";
import { Button } from "../../ui/button";
import { Field, FieldGrid, NumberInput, Select, Textarea, TextInput } from "../../ui/field";

type Test = SignalRule["test"];
export type Draft<R> = R extends unknown ? Omit<R, "id"> : never;

export const EXAMPLE_SIGNAL: Draft<SignalRule> = {
  kind: "signal",
  label: "Strong signal seen within 90 days",
  filter: 's.strength == "strong" && s.ageDays <= 90',
  test: { op: "exists" },
  effect: { points: 20 },
};
export const EXAMPLE_FACT: Draft<FactRule> = {
  kind: "fact",
  label: "Small team in Europe",
  expr: 'company.teamSize <= 50 && company.region == "europe"',
  effect: { points: 15 },
};

/** Issue paths inside one rule that have a field of their own, most specific first. */
export const RULE_ERROR_KEYS = [
  "label",
  "filter",
  "expr",
  "test.steps",
  "test.n",
  "test",
  "effect.points",
  "effect",
] as const;

export const newId = (rules: Rule[]) => {
  let n = rules.length + 1;
  while (rules.some((r) => r.id === `rule-${n}`)) n++;
  return `rule-${n}`;
};

export const expressionOf = (rule: Rule) => (rule.kind === "signal" ? rule.filter : rule.expr);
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

/** One rule as a card nested in its row; `errors` maps a field key to its message. */
export function RuleCard({
  rule,
  position,
  errors,
  onChange,
  onRemove,
}: {
  rule: Rule;
  position: number;
  errors: Record<string, string>;
  onChange: (rule: Rule) => void;
  onRemove: () => void;
}) {
  const text = expressionOf(rule);
  const check = text.trim() === "" ? null : checkExpression(rule.kind, text);
  const issue = errors[expressionField(rule)];
  const expressionError =
    uniq([...(check && !check.ok ? [check.message] : []), ...(issue ? [issue] : [])]).join(" ") ||
    undefined;
  const points = "points" in rule.effect ? rule.effect.points : null;

  return (
    <fieldset
      aria-label={`Rule ${position}`}
      className="m-0 min-w-0 rounded-[var(--field-radius,var(--radius-md))] border-0 bg-sunken p-0 [--rule-radius:var(--field-radius,var(--radius-md))]"
    >
      <div className="flex flex-col gap-4 p-3 [--field-radius:max(4px,calc(var(--rule-radius)-var(--space-3)))]">
        <div className="flex items-center justify-between gap-2">
          <span className="text-label text-ink">Rule {position}</span>
          <Button
            size="sm"
            variant="danger"
            aria-label={`Remove rule ${position}`}
            onClick={onRemove}
          >
            Remove
          </Button>
        </div>
        <FieldGrid>
          <Field label="Kind">
            <Select
              value={rule.kind}
              onChange={(e) => onChange(withKind(rule, e.target.value as Rule["kind"]))}
            >
              <option value="fact">fact</option>
              <option value="signal">signal</option>
            </Select>
          </Field>
          <Field label="Label" error={errors.label}>
            <TextInput
              value={rule.label}
              onChange={(e) => onChange({ ...rule, label: e.target.value })}
            />
          </Field>
        </FieldGrid>
        <Field label="Expression" error={expressionError}>
          <Textarea
            mono
            value={text}
            onChange={(e) =>
              onChange(
                rule.kind === "signal"
                  ? { ...rule, filter: e.target.value }
                  : { ...rule, expr: e.target.value },
              )
            }
          />
        </Field>
        {rule.kind === "signal" && (
          <FieldGrid>
            <Field label="Test" error={errors.test}>
              <Select
                value={rule.test.op}
                onChange={(e) => onChange(withTest(rule, e.target.value as Test["op"]))}
              >
                <option value="exists">exists</option>
                <option value="missing">missing</option>
                <option value="atLeast">at least n</option>
              </Select>
            </Field>
            {rule.test.op === "missing" && (
              <Field label="Steps" error={errors["test.steps"]}>
                <Select
                  multiple
                  className="h-auto! rounded-[var(--field-radius)]! py-2"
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
                </Select>
              </Field>
            )}
            {rule.test.op === "atLeast" && (
              <Field label="Count" error={errors["test.n"]}>
                <NumberInput
                  value={rule.test.n}
                  onChange={(e) =>
                    onChange({ ...rule, test: { op: "atLeast", n: Number(e.target.value) } })
                  }
                />
              </Field>
            )}
          </FieldGrid>
        )}
        <FieldGrid>
          <Field label="Effect" error={errors.effect}>
            <Select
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
            </Select>
          </Field>
          {points !== null && (
            <Field label="Points" error={errors["effect.points"]}>
              <NumberInput
                value={Number.isNaN(points) ? "" : points}
                onChange={(e) => onChange({ ...rule, effect: { points: Number(e.target.value) } })}
              />
            </Field>
          )}
        </FieldGrid>
      </div>
    </fieldset>
  );
}
