import { type ASTNode, Environment } from "@marcbachmann/cel-js";

const env = new Environment({
  unlistedVariablesAreDyn: false,
  limits: { maxAstNodes: 1000, maxDepth: 50, maxListElements: 200 },
});
env.registerVariable("view", "map<string, dyn>");
env.registerVariable("results", "map<string, dyn>");

function children(node: ASTNode): ASTNode[] {
  const out: ASTNode[] = [];
  const visit = (arg: unknown) => {
    if (Array.isArray(arg)) arg.forEach(visit);
    else if (arg !== null && typeof arg === "object" && "op" in arg) out.push(arg as ASTNode);
  };
  if (node.op !== "value") visit(node.args);
  return out;
}

/** Whether the condition calls `matches()`, whose regex backtracking is unbounded. */
function callsMatches(node: ASTNode): boolean {
  if ((node.op === "call" || node.op === "rcall") && node.args[0] === "matches") return true;
  return children(node).some(callsMatches);
}

export type CheckResult = { ok: true } | { ok: false; message: string };

/** Type-checks a branch condition; only an expression that yields true or false is ok. */
export function checkCondition(expr: string): CheckResult {
  const result = env.check(expr);
  if (!result.valid) return { ok: false, message: result.error?.message ?? "invalid expression" };
  if (result.type !== "bool") return { ok: false, message: "expression must be true or false" };
  return callsMatches(env.parse(expr).ast)
    ? { ok: false, message: "matches() is not allowed in a branch condition" }
    : { ok: true };
}

/** Evaluates a condition over the view and the upstream results; throws when it errors or is not a bool. */
export function evaluateCondition(
  expr: string,
  context: { view: Record<string, unknown>; results: Record<string, unknown> },
): boolean {
  const out = env.evaluate(expr, context);
  if (typeof out !== "boolean") throw new Error("condition did not yield true or false");
  return out;
}
