import { Environment } from "@marcbachmann/cel-js";

const env = new Environment({
  unlistedVariablesAreDyn: false,
  limits: { maxAstNodes: 1000, maxDepth: 50, maxListElements: 200 },
});
env.registerVariable("view", "map<string, dyn>");
env.registerVariable("results", "map<string, dyn>");

export type CheckResult = { ok: true } | { ok: false; message: string };

/** Type-checks a branch condition; only an expression that yields true or false is ok. */
export function checkCondition(expr: string): CheckResult {
  const result = env.check(expr);
  if (!result.valid) return { ok: false, message: result.error?.message ?? "invalid expression" };
  if (result.type !== "bool") return { ok: false, message: "expression must be true or false" };
  return { ok: true };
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
