import { useQuery } from "@tanstack/react-query";
import {
  type EnrichStep,
  EnrichStepSchema,
  type FactRule,
  type IndustryAnchorView,
  type Rule,
  RuleEffectSchema,
  type Service,
  type ServiceView,
  type SignalRule,
} from "@willy/shared";
import { checkRules } from "@willy/shared/cel";
import { uniq, unwrap } from "../../api";
import { useClient } from "../../client-context";
import { Button } from "../../ui/button";
import {
  Field,
  FieldGrid,
  NumberInput,
  ReadField,
  Select,
  Textarea,
  TextInput,
} from "../../ui/field";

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
  "effect.rank",
  "effect",
] as const;

type EffectKind = "points" | "disqualify" | "rank";
const EFFECT_DEFAULTS: Record<EffectKind, Rule["effect"]> = {
  points: { points: 10 },
  disqualify: { disqualify: true },
  rank: { rank: 0.8 },
};
const EFFECT_WORDS: Record<EffectKind, string> = {
  points: "points",
  disqualify: "disqualify",
  rank: "Lower rank ×",
};
const effectKind = (effect: Rule["effect"]): EffectKind =>
  "points" in effect ? "points" : "rank" in effect ? "rank" : "disqualify";

const issuesOf = (r: { success: boolean; error?: { issues: { message: string }[] } }) =>
  r.error?.issues.map((i) => i.message) ?? [];

export const newId = (rules: Rule[]) => {
  let n = rules.length + 1;
  while (rules.some((r) => r.id === `rule-${n}`)) n++;
  return `rule-${n}`;
};

/** The keys of the live industry anchors; undefined until they load. */
export function useIndustryKeys(): ReadonlySet<string> | undefined {
  const client = useClient();
  const { data } = useQuery({
    queryKey: ["industries"],
    queryFn: async () => unwrap<IndustryAnchorView[]>(await client.industries.$get()),
    select: (anchors) =>
      new Set(
        anchors.filter((a) => a.archivedAt === null).map((a) => a.key),
      ) as ReadonlySet<string>,
  });
  return data;
}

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

/** One rule as a card nested in its tab; `errors` maps a field key to its message. */
export function RuleCard({
  rule,
  position,
  errors,
  industries,
  editing,
  onChange,
  onRemove,
}: {
  rule: Rule;
  position: number;
  errors: Record<string, string>;
  industries: ReadonlySet<string> | undefined;
  editing: boolean;
  onChange: (rule: Rule) => void;
  onRemove: () => void;
}) {
  const text = expressionOf(rule);
  const blank = text.trim() === "";
  const live = checkRules([rule], industries);
  const liveAt = (key: string) =>
    live.filter((i) => i.path.slice(2).join(".") === key).map((i) => i.message);
  const errorOf = (key: string, own: string[]) =>
    uniq([...own, ...(errors[key] ? [errors[key]] : [])]).join(" ") || undefined;
  const expressionError = errorOf(
    expressionField(rule),
    blank ? [] : liveAt(expressionField(rule)),
  );
  const stepsError = errorOf("test.steps", liveAt("test.steps"));
  const { effect } = rule;
  const rank = "rank" in effect ? effect.rank : null;
  const rankError = errorOf(
    "effect.rank",
    rank === null ? [] : issuesOf(RuleEffectSchema.safeParse(effect)),
  );
  const points = "points" in effect ? effect.points : null;

  if (!editing) return <RuleView rule={rule} position={position} />;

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
            className="field-sizing-content"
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
              <Field label="Steps" error={stepsError}>
                <StepsSelect
                  steps={rule.test.steps}
                  onChange={(steps) => onChange({ ...rule, test: { op: "missing", steps } })}
                />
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
              value={effectKind(effect)}
              onChange={(e) =>
                onChange({ ...rule, effect: EFFECT_DEFAULTS[e.target.value as EffectKind] })
              }
            >
              <option value="points">points</option>
              <option value="disqualify">disqualify</option>
              <option value="rank">{EFFECT_WORDS.rank}</option>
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
          {rank !== null && (
            <Field label="Rank ×" error={rankError}>
              <NumberInput
                step={0.05}
                value={Number.isNaN(rank) ? "" : rank}
                onChange={(e) => onChange({ ...rule, effect: { rank: Number(e.target.value) } })}
              />
            </Field>
          )}
        </FieldGrid>
      </div>
    </fieldset>
  );
}

/** The step list of a missing rule; the same list, disabled, when viewing. */
function StepsSelect({
  steps,
  disabled,
  onChange,
}: {
  steps: EnrichStep[];
  disabled?: boolean;
  onChange?: (steps: EnrichStep[]) => void;
}) {
  return (
    <Select
      multiple
      disabled={disabled}
      className="h-auto! rounded-[var(--field-radius)]! py-2"
      value={steps}
      onChange={(e) =>
        onChange?.(Array.from(e.target.selectedOptions, (o) => EnrichStepSchema.parse(o.value)))
      }
    >
      {EnrichStepSchema.options.map((step) => (
        <option key={step} value={step}>
          {step}
        </option>
      ))}
    </Select>
  );
}

const TEST_WORDS = { exists: "exists", missing: "missing", atLeast: "at least n" } as const;

/** A rule read-only, laid out like its `RuleCard` so toggling Edit moves nothing. */
function RuleView({ rule, position }: { rule: Rule; position: number }) {
  return (
    <fieldset
      aria-label={`Rule ${position}`}
      className="m-0 min-w-0 rounded-[var(--field-radius,var(--radius-md))] border-0 bg-sunken p-0 [--rule-radius:var(--field-radius,var(--radius-md))]"
    >
      <div className="flex flex-col gap-4 p-3 [--field-radius:max(4px,calc(var(--rule-radius)-var(--space-3)))]">
        <div className="flex h-7 items-center justify-between gap-2">
          <span className="text-label text-ink">Rule {position}</span>
        </div>
        <FieldGrid>
          <ReadField label="Kind">{rule.kind}</ReadField>
          <ReadField label="Label">{rule.label}</ReadField>
        </FieldGrid>
        <ReadField label="Expression" block mono>
          {expressionOf(rule)}
        </ReadField>
        {rule.kind === "signal" && (
          <FieldGrid>
            <ReadField label="Test">{TEST_WORDS[rule.test.op]}</ReadField>
            {rule.test.op === "missing" && (
              <Field label="Steps">
                <StepsSelect steps={rule.test.steps} disabled />
              </Field>
            )}
            {rule.test.op === "atLeast" && <ReadField label="Count">{rule.test.n}</ReadField>}
          </FieldGrid>
        )}
        <FieldGrid>
          <ReadField label="Effect">{EFFECT_WORDS[effectKind(rule.effect)]}</ReadField>
          {"points" in rule.effect && <ReadField label="Points">{rule.effect.points}</ReadField>}
          {"rank" in rule.effect && <ReadField label="Rank ×">{rule.effect.rank}</ReadField>}
        </FieldGrid>
      </div>
    </fieldset>
  );
}

/** Rules being edited, with the service they were loaded from. */
export interface RulesDraft {
  rules: Rule[];
  threshold: string;
  from: ServiceView;
}

export const toRulesDraft = (s: ServiceView): RulesDraft => ({
  rules: s.rules,
  threshold: String(s.llmThreshold),
  from: s,
});

export const rulesDirty = (s: Service, draft: RulesDraft | null) =>
  draft !== null &&
  JSON.stringify([draft.rules, draft.threshold]) !==
    JSON.stringify([s.rules, String(s.llmThreshold)]);
