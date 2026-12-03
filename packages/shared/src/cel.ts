import { Environment, EvaluationError } from "@marcbachmann/cel-js";
import type { CompanyFacts } from "./facts";
import type {
  Rule,
  RuleMatch,
  RuleMiss,
  RuleMissReason,
  ServiceEvaluation,
  SignalRule,
} from "./rules";
import type { EnrichStep, Signal } from "./signals";

type RuleKind = "signal" | "fact";
type FieldTable = Record<string, string>;

const SIGNAL_VALUE_FIELDS: FieldTable = {
  provider: "string",
  vendor: "string",
  host: "string",
  target: "string",
  issuer: "string",
  name: "string",
  category: "string",
  version: "string",
  kind: "string",
  hosting: "string",
  title: "string",
  path: "string",
  board: "string",
  location: "string",
  keywords: "list<string>",
  login: "string",
  publicRepos: "int",
  languages: "list<string>",
  repo: "string",
  count: "int",
  min: "int",
  max: "int",
  asOf: "string",
  country: "string",
  city: "string",
  year: "int",
  role: "string",
  author: "string",
  platform: "string",
  publishedAt: "string",
  sources: "list<string>",
  source: "string",
  noticeId: "string",
  buyer: "string",
  matchedBy: "string",
  noticeType: "string",
  currency: "string",
  deadline: "string",
  activity: "string",
  valueAmount: "double",
  cpv: "list<string>",
  region: "string",
  area: "string",
};

const SIGNAL_FIELDS: FieldTable = {
  type: "string",
  step: "string",
  strength: "string",
  url: "string",
  evidence: "string",
  ageDays: "int",
};

const COMPANY_FIELDS: FieldTable = {
  teamSize: "int",
  region: "string",
  isHiring: "bool",
  foundedYear: "int",
  hqCountry: "string",
};

const LIMITS = { maxAstNodes: 1000, maxDepth: 50, maxListElements: 200 };
const MS_PER_DAY = 86_400_000;

function createEnv(kind: RuleKind): Environment {
  const env = new Environment({ unlistedVariablesAreDyn: false, limits: LIMITS });
  if (kind === "signal") {
    env.registerType("SignalValue", { fields: SIGNAL_VALUE_FIELDS });
    env.registerType("Signal", { fields: { ...SIGNAL_FIELDS, value: "SignalValue" } });
    env.registerVariable("s", "Signal");
  } else {
    env.registerType("Company", { fields: COMPANY_FIELDS });
    env.registerVariable("company", "Company");
  }
  return env;
}

const envs: Record<RuleKind, Environment> = {
  signal: createEnv("signal"),
  fact: createEnv("fact"),
};

const describe = (prefix: string, fields: FieldTable) =>
  Object.entries(fields).map(([name, type]) => ({ name: `${prefix}.${name}`, type }));

/** The variables an expression can use, for the rule editor. */
export const RULE_FIELDS: {
  signal: { name: string; type: string }[];
  company: { name: string; type: string }[];
} = {
  signal: [...describe("s", SIGNAL_FIELDS), ...describe("s.value", SIGNAL_VALUE_FIELDS)],
  company: describe("company", COMPANY_FIELDS),
};

export type CheckResult = { ok: true } | { ok: false; message: string };

/** Type-checks an expression for a rule kind; only a boolean expression is ok. */
export function checkExpression(kind: RuleKind, expr: string): CheckResult {
  const result = envs[kind].check(expr);
  if (!result.valid) return { ok: false, message: result.error?.message ?? "invalid expression" };
  if (result.type !== "bool") return { ok: false, message: "expression must be true or false" };
  return { ok: true };
}

/** The checker's complaints about a rule list, each with its path into the list. */
export function checkRules(rules: Rule[]): { path: (string | number)[]; message: string }[] {
  const issues: { path: (string | number)[]; message: string }[] = [];
  rules.forEach((rule, i) => {
    const field = rule.kind === "signal" ? "filter" : "expr";
    const text = rule.kind === "signal" ? rule.filter : rule.expr;
    const result = checkExpression(rule.kind, text);
    if (!result.ok) issues.push({ path: ["rules", i, field], message: result.message });
  });
  return issues;
}

export type EvalSignal = {
  key: string;
  type: Signal["type"];
  step: EnrichStep;
  strength: Signal["strength"];
  url: string;
  evidence?: string;
  observedAt: string;
  firstSeenAt: string;
  value: Signal["value"];
};

type Compiled = (context: Record<string, unknown>) => unknown;
const CACHE_LIMIT = 500;
const compiled = new Map<string, Compiled>();

function compile(kind: RuleKind, expr: string): Compiled | null {
  const id = `${kind}\0${expr}`;
  const hit = compiled.get(id);
  if (hit) return hit;
  let fn: Compiled;
  try {
    fn = envs[kind].parse(expr) as Compiled;
  } catch {
    return null;
  }
  if (compiled.size >= CACHE_LIMIT) compiled.delete(compiled.keys().next().value as string);
  compiled.set(id, fn);
  return fn;
}

function isTrue(kind: RuleKind, expr: string, context: Record<string, unknown>): boolean {
  try {
    return compile(kind, expr)?.(context) === true;
  } catch (error) {
    if (error instanceof EvaluationError) return false;
    throw error;
  }
}

const bindInt = (value: unknown): bigint | undefined =>
  typeof value === "number" && Number.isFinite(value) ? BigInt(Math.round(value)) : undefined;

function bindValue(value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, field] of Object.entries(value)) {
    const bound = SIGNAL_VALUE_FIELDS[name] === "int" ? bindInt(field) : field;
    if (bound !== undefined) out[name] = bound;
  }
  return out;
}

function bindSignal(s: EvalSignal, now: Date): Record<string, unknown> {
  const ageDays = bindInt(
    Math.max(0, Math.floor((now.getTime() - Date.parse(s.firstSeenAt)) / MS_PER_DAY)),
  );
  return {
    type: s.type,
    step: s.step,
    strength: s.strength,
    url: s.url,
    evidence: s.evidence ?? "",
    ...(ageDays === undefined ? {} : { ageDays }),
    value: bindValue(s.value as Record<string, unknown>),
  };
}

function bindFacts(facts: CompanyFacts): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, type] of Object.entries(COMPANY_FIELDS)) {
    const field = facts[name as keyof CompanyFacts];
    const bound = type === "int" ? bindInt(field) : field;
    if (bound !== undefined) out[name] = bound;
  }
  return out;
}

function dedupeByKey(signals: EvalSignal[]): EvalSignal[] {
  const byKey = new Map<string, EvalSignal>();
  for (const s of signals) {
    const seen = byKey.get(s.key);
    if (!seen) {
      byKey.set(s.key, s);
      continue;
    }
    byKey.set(s.key, {
      ...seen,
      firstSeenAt: [s.firstSeenAt, seen.firstSeenAt].sort()[0] as string,
      observedAt: [s.observedAt, seen.observedAt].sort()[1] as string,
    });
  }
  return [...byKey.values()];
}

type Outcome = { match: Pick<RuleMatch, "signalKeys" | "checked"> } | { miss: RuleMissReason };

function signalRuleOutcome(
  rule: SignalRule,
  accepted: string[],
  completed: Partial<Record<EnrichStep, Date>>,
): Outcome {
  const { test } = rule;
  if (test.op === "exists")
    return accepted.length >= 1
      ? { match: { signalKeys: accepted, checked: [] } }
      : { miss: { kind: "none" } };
  if (test.op === "atLeast")
    return accepted.length >= test.n
      ? { match: { signalKeys: accepted, checked: [] } }
      : { miss: { kind: "short", needed: test.n, signalKeys: accepted } };
  if (accepted.length > 0) return { miss: { kind: "present", signalKeys: accepted } };
  const pending = test.steps.filter((step) => !completed[step]);
  if (pending.length > 0) return { miss: { kind: "pending", steps: pending } };
  const checked = test.steps.flatMap((step) => {
    const at = completed[step];
    return at ? [{ step, at: at.toISOString() }] : [];
  });
  return { match: { signalKeys: [], checked } };
}

function factOutcome(expr: string, company: Record<string, unknown>): Outcome {
  try {
    const result = compile("fact", expr)?.(company);
    if (result === true) return { match: { signalKeys: [], checked: [] } };
    return { miss: { kind: "fact", known: result === false } };
  } catch (error) {
    if (error instanceof EvaluationError) return { miss: { kind: "fact", known: false } };
    throw error;
  }
}

/** Scores a company's signals and facts against a service's rules. */
export function evaluateRules(
  rules: Rule[],
  threshold: number,
  signals: EvalSignal[],
  facts: CompanyFacts,
  completed: Partial<Record<EnrichStep, Date>>,
  now: Date,
): ServiceEvaluation {
  const unique = dedupeByKey(signals);
  const bound = unique.map((s) => ({ key: s.key, context: { s: bindSignal(s, now) } }));
  const company = { company: bindFacts(facts) };
  const matches: RuleMatch[] = [];
  const misses: RuleMiss[] = [];
  for (const rule of rules) {
    const outcome =
      rule.kind === "fact"
        ? factOutcome(rule.expr, company)
        : signalRuleOutcome(
            rule,
            bound.filter((b) => isTrue("signal", rule.filter, b.context)).map((b) => b.key),
            completed,
          );
    const head = {
      ruleId: rule.id,
      label: rule.label,
      points: "points" in rule.effect ? rule.effect.points : null,
      disqualify: "disqualify" in rule.effect,
    };
    if ("match" in outcome) matches.push({ ...head, ...outcome.match });
    else misses.push({ ...head, reason: outcome.miss });
  }
  const score = matches.reduce((sum, m) => sum + (m.points ?? 0), 0);
  const disqualified = matches.some((m) => m.disqualify);
  return { score, passed: !disqualified && score >= threshold, disqualified, matches, misses };
}
