import { type ASTNode, Environment } from "@marcbachmann/cel-js";
import type { JsonValue } from "@willy/shared/engine";
import type { NodeContext } from "./types";

const env = new Environment({
  unlistedVariablesAreDyn: false,
  limits: { maxAstNodes: 1000, maxDepth: 50, maxListElements: 200 },
});
env.registerVariable("entity", "dyn");
env.registerVariable("view", "map<string, dyn>");
env.registerVariable("results", "map<string, dyn>");
env.registerVariable("trigger", "dyn");
env.registerVariable("seenAt", "map<string, google.protobuf.Timestamp>");
env.registerVariable("now", "google.protobuf.Timestamp");

/** What an expression sees: the run's entity with its domain and name (null without one), the view's values by kind, the upstream results, the trigger, when each kind was last seen and the pass's time. */
export interface CelContext {
  entity: Record<string, unknown> | null;
  view: Record<string, unknown>;
  results: Record<string, unknown>;
  trigger: unknown;
  seenAt: Record<string, Date>;
  now: Date;
}

/** Reads the variables an expression of this node sees. */
export async function celContext(ctx: NodeContext): Promise<CelContext> {
  const [{ findings }, results, identity] = await Promise.all([
    ctx.view(),
    ctx.results(),
    ctx.identity(),
  ]);
  const view = Object.fromEntries(Object.entries(findings).map(([kind, f]) => [kind, f.value]));
  const entity = ctx.entity ? { ...ctx.entity, ...identity } : null;
  const seenAt = Object.fromEntries(
    Object.entries(findings).map(([kind, f]) => [kind, new Date(f.seenAt)]),
  );
  return { entity, view, results, trigger: ctx.trigger, seenAt, now: ctx.now };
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

/** Whether the expression calls `matches()`, whose regex backtracking is unbounded. */
function callsMatches(node: ASTNode): boolean {
  if ((node.op === "call" || node.op === "rcall") && node.args[0] === "matches") return true;
  return children(node).some(callsMatches);
}

const COMPREHENSIONS = new Set(["map", "filter", "all", "exists", "exists_one"]);

/** Whether a comprehension (map, filter, all, exists, exists_one) sits in the body of another. */
function nestsComprehension(node: ASTNode, inBody = false): boolean {
  if (node.op === "rcall" && COMPREHENSIONS.has(node.args[0] as string)) {
    if (inBody) return true;
    const [, receiver, body] = node.args as [string, ASTNode, unknown[]];
    return (
      nestsComprehension(receiver) || body.some((n) => isNode(n) && nestsComprehension(n, true))
    );
  }
  return children(node).some((child) => nestsComprehension(child, inBody));
}

const isNode = (value: unknown): value is ASTNode =>
  value !== null && typeof value === "object" && "op" in value;

export type CheckResult = { ok: true } | { ok: false; message: string };

/** Type-checks an expression of any result type; `matches()` is refused. */
export function checkExpression(expr: string): CheckResult & { type?: string } {
  const result = env.check(expr);
  if (!result.valid) return { ok: false, message: result.error?.message ?? "invalid expression" };
  const { ast } = env.parse(expr);
  if (callsMatches(ast)) return { ok: false, message: "matches() is not allowed in an expression" };
  if (nestsComprehension(ast)) {
    return {
      ok: false,
      message: "a map, filter, all, exists or exists_one may not contain another",
    };
  }
  return { ok: true, type: result.type };
}

/** Type-checks a branch condition; only an expression that yields true or false is ok. */
export function checkCondition(expr: string): CheckResult {
  const checked = checkExpression(expr);
  if (checked.ok && checked.type !== "bool") {
    return { ok: false, message: "expression must be true or false" };
  }
  return checked;
}

/** Evaluates a condition; throws when it errors or is not a bool. */
export function evaluateCondition(expr: string, context: CelContext): boolean {
  const out = env.evaluate(expr, context);
  if (typeof out !== "boolean") throw new Error("condition did not yield true or false");
  return out;
}

/** Evaluates an expression to JSON, ints as numbers; throws when it errors or yields a value JSON cannot hold. */
export function evaluate(expr: string, context: CelContext): JsonValue {
  return toJson(env.evaluate(expr, context));
}

function toNumber(n: bigint): number {
  if (n > BigInt(Number.MAX_SAFE_INTEGER) || n < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new Error("integer out of range for JSON");
  }
  return Number(n);
}

/** A CEL uint, which holds its bigint in `value`. */
const isUint = (v: object): v is { value: bigint } =>
  "value" in v && typeof (v as { value: unknown }).value === "bigint";

const DURATION_PROTOTYPE = Object.getPrototypeOf(env.evaluate('duration("0s")'));

/** A CEL duration; the library does not export its class. */
const isDuration = (v: unknown): v is object =>
  typeof v === "object" && v !== null && Object.getPrototypeOf(v) === DURATION_PROTOTYPE;

function toJson(v: unknown): JsonValue {
  if (v === null || typeof v === "string" || typeof v === "boolean") return v;
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new Error("a non-finite number is not JSON");
    return v;
  }
  if (typeof v === "bigint") return toNumber(v);
  if (Array.isArray(v)) return v.map(toJson);
  if (v instanceof Date) return v.toISOString();
  if (isDuration(v)) return v.toString();
  if (typeof v === "object") {
    if (isUint(v)) return toNumber(v.value);
    const proto = Object.getPrototypeOf(v);
    if (proto === Object.prototype || proto === null) {
      return Object.fromEntries(Object.entries(v).map(([k, item]) => [k, toJson(item)]));
    }
  }
  throw new Error("value is not JSON");
}
