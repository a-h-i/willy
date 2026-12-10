import type { Tool, ToolContext } from "@willy/harness";
import { type Candidate, type Filters, FiltersSchema, SourceConfigSchemas } from "@willy/shared";
import type { JsonSchema, JsonValue, StepResult } from "@willy/shared/engine";
import { z } from "zod";
import type { RobotsCache } from "../../net/robots";
import type { PluginDeps, ToolFactory } from "../deps";
import { candidatesToResult } from "./adapter";
import type { SourceCtx } from "./common";
import { discoverHn } from "./hn";
import { discoverList } from "./list";
import { discoverYc } from "./yc";

type SourceRunCtx = SourceCtx & { robots?: RobotsCache };

interface Spec<I extends { filters?: Filters }> {
  name: string;
  description: string;
  schema: z.ZodType<I>;
  discover(input: I, ctx: SourceRunCtx, now: Date): Promise<Candidate[]>;
}

const filtersInput = { filters: FiltersSchema.optional() };

function sourceTool<I extends { filters?: Filters }>(spec: Spec<I>): ToolFactory {
  const suffix = spec.name.slice("source.".length);
  return (deps: PluginDeps): Tool => ({
    declaration: {
      name: spec.name,
      version: "1",
      description: spec.description,
      inputSchema: z.toJSONSchema(spec.schema, { io: "input" }) as JsonSchema,
      sideEffect: false,
      lane: "deterministic",
    },
    async run(input: JsonValue, ctx: ToolContext): Promise<StepResult> {
      const now = deps.now?.() ?? new Date();
      const parsed = spec.schema.parse(input);
      const sourceCtx: SourceRunCtx = {
        signal: ctx.signal,
        log: ctx.log,
        fetch: deps.fetch,
        spacingMs: deps.spacingMs,
        robots: deps.robots,
      };
      const candidates = await spec.discover(parsed, sourceCtx, now);
      return candidatesToResult(candidates, {
        sourceName: suffix,
        filters: parsed.filters,
        now,
        log: ctx.log,
      });
    },
  });
}

export const sourceToolFactories: ToolFactory[] = [
  sourceTool({
    name: "source.yc",
    description: "Lists the companies of the Y Combinator directory.",
    schema: z.object(filtersInput),
    discover: (_input, ctx) => discoverYc({}, ctx),
  }),
  sourceTool({
    name: "source.hn",
    description:
      "Lists the companies behind recent Show HN posts or the latest Who is hiring thread.",
    schema: SourceConfigSchemas.hn.extend(filtersInput),
    discover: (input, ctx) => discoverHn({ mode: input.mode }, ctx),
  }),
  sourceTool({
    name: "source.list",
    description: "Lists the companies of a Markdown table or CSV document at a URL.",
    schema: SourceConfigSchemas.list.extend(filtersInput),
    discover: (input, ctx) => discoverList(input, ctx),
  }),
];
