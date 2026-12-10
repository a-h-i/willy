import { type ASTNode, Environment } from "@marcbachmann/cel-js";

const env = new Environment({
  unlistedVariablesAreDyn: false,
  limits: { maxAstNodes: 1000, maxDepth: 50, maxListElements: 200 },
});
env.registerVariable("view", "map<string, dyn>");
env.registerVariable("results", "map<string, dyn>");

const MACROS = new Set(["map", "filter", "all", "exists", "exists_one"]);

function children(node: ASTNode): ASTNode[] {
  const out: ASTNode[] = [];
  const visit = (arg: unknown) => {
    if (Array.isArray(arg)) arg.forEach(visit);
    else if (arg !== null && typeof arg === "object" && "op" in arg) out.push(arg as ASTNode);
  };
  if (node.op !== "value") visit(node.args);
  return out;
}

const isMacro = (node: ASTNode) => node.op === "rcall" && MACROS.has(node.args[0]);

/** The first construct a branch condition may not use: `matches()` or a list macro inside another macro's body. */
function forbiddenConstruct(node: ASTNode, inMacroBody = false): string | null {
  if ((node.op === "call" || node.op === "rcall") && node.args[0] === "matches")
    return "matches() is not allowed in a branch condition";
  if (isMacro(node)) {
    if (inMacroBody) return "nested list macros are not allowed in a branch condition";
    const [, range, [variable, body]] = node.args;
    return (
      forbiddenConstruct(range, false) ??
      forbiddenConstruct(variable, true) ??
      forbiddenConstruct(body, true)
    );
  }
  for (const child of children(node)) {
    const found = forbiddenConstruct(child, inMacroBody);
    if (found !== null) return found;
  }
  return null;
}

export type CheckResult = { ok: true } | { ok: false; message: string };

/** Type-checks a branch condition; only an expression that yields true or false is ok. */
export function checkCondition(expr: string): CheckResult {
  const result = env.check(expr);
  if (!result.valid) return { ok: false, message: result.error?.message ?? "invalid expression" };
  if (result.type !== "bool") return { ok: false, message: "expression must be true or false" };
  const forbidden = forbiddenConstruct(env.parse(expr).ast);
  return forbidden === null ? { ok: true } : { ok: false, message: forbidden };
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
