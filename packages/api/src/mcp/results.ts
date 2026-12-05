import type { CallToolResult } from "@modelcontextprotocol/server";
import { type Logger, silentLogger } from "@willy/shared/log";
import type { z } from "zod";
import { errorMessage } from "../issues/record";

/** The most characters a tool result's compact JSON may hold. */
export const RESULT_BUDGET = 40_000;

/** A successful tool result: the data as compact JSON in one text block. */
export function toolResult(data: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data) }], isError: false };
}

/** A refused call: `{ error, message, hint, ...extra }` as a tool result with `isError`. */
export function toolError(
  error: string,
  message: string,
  hint: string,
  extra: object = {},
): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify({ error, message, hint, ...extra }) }],
    isError: true,
  };
}

/** Fixes for unknown fields an agent is known to send. */
const KNOWN_FIELD_FIXES: Record<string, string> = {
  urls: "use addUrls / removeUrls",
};

/** A path into the input as `items[0].name`. */
function fieldOf(path: PropertyKey[]): string {
  return path
    .map((part, i) =>
      typeof part === "number" ? `[${part}]` : `${i === 0 ? "" : "."}${String(part)}`,
    )
    .join("");
}

const exampleOf = (tool: { name: string; example: unknown }) =>
  `example: ${tool.name} ${JSON.stringify(tool.example)}`;

const MAX_SPLIT_EXAMPLE_CHARS = 500;

/** The tool's call with the first `max` of the sent array, or its own example when that is long or the array is not at the root. */
function splitExample(
  tool: { name: string; example: unknown },
  field: PropertyKey[],
  args: unknown,
  max: number,
) {
  const [key] = field;
  const sent =
    typeof key === "string" && field.length === 1 ? (args as Record<string, unknown>)?.[key] : null;
  const split = Array.isArray(sent)
    ? `${tool.name} ${JSON.stringify({ [key as string]: sent.slice(0, max) })}`
    : null;
  return split !== null && split.length <= MAX_SPLIT_EXAMPLE_CHARS
    ? `example: ${split}`
    : exampleOf(tool);
}

/** Maps a failed input parse to one refusal: an array over its cap is `too_many`, anything else `invalid` with each field. */
export function inputError(
  issues: z.core.$ZodIssue[],
  tool: { name: string; example: unknown },
  args: unknown = {},
): CallToolResult {
  const tooMany = issues.find((i) => i.code === "too_big" && i.origin === "array");
  if (tooMany?.code === "too_big") {
    const max = Number(tooMany.maximum);
    const field = fieldOf(tooMany.path);
    return toolError(
      "too_many",
      `\`${field}\`: at most ${max} per call; split into calls of ≤ ${max}`,
      `split into calls of ≤ ${max}; ${splitExample(tool, tooMany.path, args, max)}`,
    );
  }
  const fields = issues.flatMap((issue) => {
    if (issue.code !== "unrecognized_keys") {
      return [{ field: fieldOf(issue.path), message: issue.message }];
    }
    return issue.keys.map((key) => {
      const fix = KNOWN_FIELD_FIXES[key];
      return {
        field: fieldOf([...issue.path, key]),
        message: fix ? `unknown field; ${fix}` : "unknown field",
      };
    });
  });
  const message = fields.map((f) => `\`${f.field || "input"}\`: ${f.message}`).join("; ");
  return toolError("invalid", message, exampleOf(tool), { fields });
}

/** A call that returns what a cut left out, with the size of its result in tokens. */
export type ToolCall = { tool: string; args: Record<string, unknown>; approxTokens: number };

/** One cut of an over-budget result. */
export type Truncation = {
  what: string;
  shown: number;
  total: number;
  rest: string | ToolCall[];
};

/** The note that a result is still over the budget after every cut. */
export type OverBudget = { what: "over_budget"; chars: number; budget: number; rest: string };

/** Cuts the result once more in place and records the cut, or returns null when it has nothing left to cut. */
export type BudgetCut<T> = (result: T) => Truncation | null;

const REST_FEWER = "ask for fewer items in one call";

/** What the caller can do about an over-budget result of a tool that is not cut. */
const REST_BY_TOOL: Record<string, string> = {
  get_offer: "call get_offer without includeInactive; read full services with get_service_details",
  get_service_details: "ask for fewer slugs in one call",
};

/** Tools whose results have no budget. */
const UNBUDGETED = new Set(["get_full"]);

const overBudgetNote = (chars: number, rest = REST_FEWER): OverBudget => ({
  what: "over_budget",
  chars,
  budget: RESULT_BUDGET,
  rest,
});

const overBudget = (result: unknown) => JSON.stringify(result).length > RESULT_BUDGET;

/** Applies the cuts in order while the result is over the budget; each cut's latest record replaces its earlier one in `truncated`, and a result still over it says so there and is logged. */
export function guardBudget<T extends { truncated?: (Truncation | OverBudget)[] }>(
  result: T,
  cuts: BudgetCut<T>[],
  logger: Logger = silentLogger,
): T {
  for (const cut of cuts) {
    while (overBudget(result)) {
      const made = cut(result);
      if (made === null) break;
      result.truncated ??= [];
      const truncated = result.truncated;
      const earlier = truncated.findIndex((t) => t.what === made.what);
      if (earlier === -1) truncated.push(made);
      else truncated[earlier] = made;
    }
  }
  const chars = JSON.stringify(result).length;
  if (chars > RESULT_BUDGET) {
    logger.error({ chars, budget: RESULT_BUDGET }, "mcp result over budget");
    result.truncated ??= [];
    result.truncated.push(overBudgetNote(chars));
  }
  return result;
}

/** The result as it is, or with an `over_budget` entry in `truncated` and an error logged when its JSON is past the budget and no cut has said so. */
export function flagOverBudget(
  result: CallToolResult,
  tool: string,
  logger: Logger,
): CallToolResult {
  const block = result.content[0];
  if (result.isError || block?.type !== "text" || block.text.length <= RESULT_BUDGET) return result;
  if (UNBUDGETED.has(tool)) return result;
  const data = JSON.parse(block.text) as { truncated?: (Truncation | OverBudget)[] };
  if (data.truncated?.some((t) => t.what === "over_budget")) return result;
  logger.error({ tool, chars: block.text.length, budget: RESULT_BUDGET }, "mcp result over budget");
  data.truncated = [
    ...(data.truncated ?? []),
    overBudgetNote(block.text.length, REST_BY_TOOL[tool]),
  ];
  return toolResult(data);
}

/** A failure as loggable fields: the innermost cause's message and Postgres code, never the failed query's params. */
export function failureOf(err: unknown): { cause: string; code?: string } {
  let inner = err;
  while (inner instanceof Error && inner.cause instanceof Error) inner = inner.cause;
  const code = (inner as { code?: unknown } | null)?.code;
  return { cause: errorMessage(err), ...(typeof code === "string" ? { code } : {}) };
}
