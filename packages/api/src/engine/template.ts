import { errorMessage } from "@willy/shared/log";
import { type CelContext, type CheckResult, checkExpression, evaluate } from "./cel";

type Part = { text: string } | { expr: string; at: number };

/** Splits text into literal runs and `{{ expression }}` parts; an unclosed `{{` is an error. */
function parse(text: string): Part[] | string {
  const parts: Part[] = [];
  let from = 0;
  for (;;) {
    const open = text.indexOf("{{", from);
    if (open < 0) break;
    const close = findClose(text, open + 2);
    if (close < 0) return `unclosed {{ at position ${open}`;
    if (open > from) parts.push({ text: text.slice(from, open) });
    parts.push({ expr: text.slice(open + 2, close).trim(), at: open });
    from = close + 2;
  }
  if (from < text.length) parts.push({ text: text.slice(from) });
  return parts;
}

/** The index of the `}}` closing an expression that starts at `from`, skipping strings and nested braces; -1 when none. */
function findClose(text: string, from: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (quote !== null) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "{") depth++;
    else if (c === "}") {
      if (depth === 0 && text[i + 1] === "}") return i;
      depth = Math.max(0, depth - 1);
    }
  }
  return -1;
}

/** Type-checks every `{{ expression }}` of the text; the message names the first broken one. */
export function checkTemplate(text: string): CheckResult {
  const parts = parse(text);
  if (typeof parts === "string") return { ok: false, message: parts };
  for (const part of parts) {
    if (!("expr" in part)) continue;
    const checked = checkExpression(part.expr);
    if (!checked.ok) return { ok: false, message: `{{ ${part.expr} }}: ${checked.message}` };
  }
  return { ok: true };
}

const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/** Replaces each `{{ expression }}` by its value: a string as it is, a list of strings as paragraphs, anything else as compact JSON; throws a one-line error naming the failing expression. */
export function renderTemplate(text: string, vars: CelContext): string {
  const parts = parse(text);
  if (typeof parts === "string") throw new Error(parts);
  return parts
    .map((part) => {
      if ("text" in part) return part.text;
      let value: unknown;
      try {
        value = evaluate(part.expr, vars);
      } catch (err) {
        throw new Error(`{{ ${part.expr} }}: ${errorMessage(err).split("\n")[0]}`);
      }
      if (typeof value === "string") return value;
      return isStrings(value) ? value.join("\n\n") : JSON.stringify(value);
    })
    .join("");
}
