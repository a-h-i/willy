import { type ASTNode, Environment, EvaluationError } from "@marcbachmann/cel-js";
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
import { readsTraits, TRAIT_MENU, TRAITS, type TraitFields, type TraitName } from "./traits";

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
  https: "bool",
  score: "int",
  missing: "list<string>",
  weak: "list<string>",
  weaknesses: "list<string>",
  cookies: "int",
  leaks: "list<string>",
  protocol: "string",
  notAfter: "string",
  daysLeft: "int",
  dmarc: "string",
  dmarcPct: "int",
  spf: "string",
  signed: "bool",
  present: "bool",
  expired: "bool",
  contact: "bool",
  product: "string",
  cycle: "string",
  isEol: "bool",
  eolFrom: "string",
  trait: "string",
  answer: "string",
  incidents30: "int",
  incidents90: "int",
  lastIncidentDays: "int",
  longestHours90: "int",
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
  industries: "list<string>",
  ...Object.fromEntries(TRAITS.map((t) => [t, TRAIT_MENU[t].list ? "list<string>" : "string"])),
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
  const pattern = matchesProblem(envs[kind].parse(expr).ast);
  return pattern === null ? { ok: true } : { ok: false, message: pattern };
}

const INLINE_FLAG = /\(\?[a-z]/i;

function patternProblem(pattern: string): string | null {
  if (INLINE_FLAG.test(pattern))
    return "matches() takes no inline flags such as (?i); lower-case the text with lowerAscii() and write the pattern in lower case";
  try {
    new RegExp(pattern);
  } catch (error) {
    return `matches() pattern does not compile: ${error instanceof Error ? error.message : String(error)}`;
  }
  return null;
}

/** The first problem with a string-literal `matches()` pattern in the expression, or null. */
function matchesProblem(node: ASTNode): string | null {
  const pattern = node.op === "rcall" && node.args[0] === "matches" ? node.args[2][0] : undefined;
  const literal = pattern ? stringOf(pattern) : null;
  const own = literal === null ? null : patternProblem(literal);
  if (own !== null) return own;
  for (const child of children(node)) {
    const found = matchesProblem(child);
    if (found !== null) return found;
  }
  return null;
}

const isIndustries = (node: ASTNode) =>
  node.op === "." &&
  node.args[1] === "industries" &&
  node.args[0].op === "id" &&
  node.args[0].args === "company";

const stringOf = (node: ASTNode) =>
  node.op === "value" && typeof node.args === "string" ? node.args : null;

const stringsOf = (node: ASTNode) =>
  node.op === "list" ? node.args.flatMap((n) => stringOf(n) ?? []) : [];

const isVariable = (node: ASTNode, name: string) => node.op === "id" && node.args === name;

/** The string literals a macro body over `company.industries` compares its variable with, alone or in a literal list. */
function comparedWith(name: string, node: ASTNode, keys: Set<string>): void {
  if (node.op === "==" || node.op === "!=") {
    const [left, right] = node.args;
    const key = isVariable(left, name)
      ? stringOf(right)
      : isVariable(right, name)
        ? stringOf(left)
        : null;
    if (key !== null) keys.add(key);
  }
  if (node.op === "in" && isVariable(node.args[0], name))
    for (const key of stringsOf(node.args[1])) keys.add(key);
  for (const child of children(node)) comparedWith(name, child, keys);
}

/** Whether a macro body tests its variable with `in company.industries`. */
function testsMembership(name: string, node: ASTNode): boolean {
  if (node.op === "in" && isVariable(node.args[0], name) && isIndustries(node.args[1])) return true;
  return children(node).some((child) => testsMembership(name, child));
}

function children(node: ASTNode): ASTNode[] {
  const out: ASTNode[] = [];
  const visit = (arg: unknown) => {
    if (Array.isArray(arg)) arg.forEach(visit);
    else if (arg !== null && typeof arg === "object" && "op" in arg) out.push(arg as ASTNode);
  };
  if (node.op !== "value") visit(node.args);
  return out;
}

function collectKeys(node: ASTNode, keys: Set<string>): void {
  if (node.op === "in" && isIndustries(node.args[1])) {
    const key = stringOf(node.args[0]);
    if (key !== null) keys.add(key);
  }
  if (node.op === "rcall") {
    const [variable, body] = node.args[2];
    if (variable?.op === "id" && body) {
      if (isIndustries(node.args[1])) comparedWith(variable.args, body, keys);
      else if (testsMembership(variable.args, body))
        for (const key of stringsOf(node.args[1])) keys.add(key);
    }
  }
  for (const child of children(node)) collectKeys(child, keys);
}

/** The industry keys a fact expression tests against `company.industries`, sorted; none when it does not parse. */
export function industryKeysOf(expr: string): string[] {
  let ast: ASTNode;
  try {
    ast = envs.fact.parse(expr).ast;
  } catch {
    return [];
  }
  const keys = new Set<string>();
  collectKeys(ast, keys);
  return [...keys].sort();
}

/** The industry keys a rule list names, sorted. */
export const industryKeysOfRules = (rules: Rule[]): string[] =>
  [
    ...new Set(rules.flatMap((rule) => (rule.kind === "fact" ? industryKeysOf(rule.expr) : []))),
  ].sort();

const isTraitField = (node: ASTNode): TraitName | null => {
  if ((node.op !== "." && node.op !== "[]") || node.args[0].op !== "id") return null;
  if (node.args[0].args !== "company") return null;
  const name = node.op === "." ? node.args[1] : stringOf(node.args[1]);
  return (TRAITS as readonly (string | null)[]).includes(name) ? (name as TraitName) : null;
};

/** The trait literals a fact expression compares with `==`, `!=` or `in`, as trait and literal. */
function traitLiterals(node: ASTNode, found: [TraitName, string][]): void {
  if (node.op === "==" || node.op === "!=") {
    const [left, right] = node.args;
    const trait = isTraitField(left) ?? isTraitField(right);
    const literal = stringOf(isTraitField(left) ? right : left);
    if (trait && literal !== null) found.push([trait, literal]);
  }
  if (node.op === "in") {
    const [left, right] = node.args;
    const member = isTraitField(right);
    const single = stringOf(left);
    if (member && single !== null) found.push([member, single]);
    const trait = isTraitField(left);
    if (trait) for (const literal of stringsOf(right)) found.push([trait, literal]);
  }
  for (const child of children(node)) traitLiterals(child, found);
}

/** The literals in a fact expression that are outside the values of the trait they are compared with. */
function unknownTraitLiterals(expr: string): [TraitName, string][] {
  let ast: ASTNode;
  try {
    ast = envs.fact.parse(expr).ast;
  } catch {
    return [];
  }
  const found: [TraitName, string][] = [];
  traitLiterals(ast, found);
  return found.filter(([trait, literal]) => !TRAIT_MENU[trait].values.includes(literal));
}

const TENDERS_MISSING_MESSAGE = "tenders are never checked for a company without one; use exists";

/** The checker's complaints about a rule list, each with its path into the list; with `industries`, the live keys, a key outside it is unknown. */
export function checkRules(
  rules: Rule[],
  industries?: ReadonlySet<string>,
): { path: (string | number)[]; message: string }[] {
  const issues: { path: (string | number)[]; message: string }[] = [];
  rules.forEach((rule, i) => {
    const field = rule.kind === "signal" ? "filter" : "expr";
    const text = rule.kind === "signal" ? rule.filter : rule.expr;
    const result = checkExpression(rule.kind, text);
    if (!result.ok) issues.push({ path: ["rules", i, field], message: result.message });
    else if (rule.kind === "fact") {
      for (const [trait, literal] of unknownTraitLiterals(rule.expr))
        issues.push({ path: ["rules", i, field], message: `unknown ${trait} "${literal}"` });
      for (const key of industries ? industryKeysOf(rule.expr) : [])
        if (!industries?.has(key))
          issues.push({ path: ["rules", i, field], message: `unknown industry "${key}"` });
    }
    if (rule.kind === "signal" && rule.test.op === "missing" && rule.test.steps.includes("tenders"))
      issues.push({ path: ["rules", i, "test", "steps"], message: TENDERS_MISSING_MESSAGE });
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

const MISSING_KEY = /^No such key:/;

function isTrue(
  kind: RuleKind,
  expr: string,
  context: Record<string, unknown>,
  onError: () => void,
): boolean {
  try {
    return compile(kind, expr)?.(context) === true;
  } catch (error) {
    if (error instanceof EvaluationError) {
      if (!MISSING_KEY.test(error.message)) onError();
      return false;
    }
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

/** A company's facts and its live industry keys. */
export type EvalCompany = CompanyFacts &
  Partial<TraitFields> & { industries?: string[]; researched?: boolean };

function bindFacts(facts: EvalCompany): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, type] of Object.entries(COMPANY_FIELDS)) {
    const field = facts[name as keyof EvalCompany];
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

function factOutcome(expr: string, company: Record<string, unknown>, onError: () => void): Outcome {
  try {
    const result = compile("fact", expr)?.(company);
    if (result === true) return { match: { signalKeys: [], checked: [] } };
    return { miss: { kind: "fact", known: result === false } };
  } catch (error) {
    if (error instanceof EvaluationError) {
      if (!MISSING_KEY.test(error.message)) onError();
      return { miss: { kind: "fact", known: false } };
    }
    throw error;
  }
}

const UNRESEARCHED: Outcome = { miss: { kind: "unresearched" } };

const unresearchedOr = (outcome: Outcome, rule: Rule, unresearched: boolean): Outcome =>
  "miss" in outcome && unresearched && readsTraits(rule) ? UNRESEARCHED : outcome;

/** Scores a company's signals and facts against a service's rules; `onRuleError` gets the index of a rule whose expression threw, once per rule. */
export function evaluateRules(
  rules: Rule[],
  threshold: number,
  signals: EvalSignal[],
  company: EvalCompany,
  completed: Partial<Record<EnrichStep, Date>>,
  now: Date,
  onRuleError?: (ruleIndex: number) => void,
): ServiceEvaluation {
  const unique = dedupeByKey(signals);
  const bound = unique.map((s) => ({ key: s.key, context: { s: bindSignal(s, now) } }));
  const context = { company: bindFacts(company) };
  const matches: RuleMatch[] = [];
  const misses: RuleMiss[] = [];
  for (const [index, rule] of rules.entries()) {
    let reported = false;
    const onError = () => {
      if (reported) return;
      reported = true;
      onRuleError?.(index);
    };
    const outcome =
      rule.kind === "fact"
        ? unresearchedOr(
            factOutcome(rule.expr, context, onError),
            rule,
            company.researched === false,
          )
        : signalRuleOutcome(
            rule,
            bound
              .filter((b) => isTrue("signal", rule.filter, b.context, onError))
              .map((b) => b.key),
            completed,
          );
    const head = {
      ruleId: rule.id,
      label: rule.label,
      points: "points" in rule.effect ? rule.effect.points : null,
      disqualify: "disqualify" in rule.effect,
      ...("rank" in rule.effect && { rank: rule.effect.rank }),
    };
    if ("match" in outcome) matches.push({ ...head, ...outcome.match });
    else misses.push({ ...head, reason: outcome.miss });
  }
  const score = matches.reduce((sum, m) => sum + (m.points ?? 0), 0);
  const disqualified = matches.some((m) => m.disqualify);
  return { score, passed: !disqualified && score >= threshold, disqualified, matches, misses };
}
