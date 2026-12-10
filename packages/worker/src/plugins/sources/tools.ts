import { QuotaExhausted, type Tool, type ToolContext } from "@willy/harness";
import {
  type Candidate,
  type Filters,
  FiltersSchema,
  SourceConfigSchemas,
  TenderSelectionSchema,
} from "@willy/shared";
import {
  type JsonSchema,
  type JsonValue,
  type StepResult,
  toolCapability,
} from "@willy/shared/engine";
import { z } from "zod";
import type { RobotsCache } from "../../net/robots";
import type { PluginDeps, ToolFactory } from "../deps";
import type { SourceRunOutput } from "../step-schemas";
import { candidatesToResult } from "./adapter";
import type { SourceCtx } from "./common";
import { discoverHn } from "./hn";
import { discoverList } from "./list";
import { discoverTed } from "./ted";
import { discoverUkCf, discoverUkFts, SourceRefused } from "./uk-ocds";
import { discoverYc } from "./yc";

type SourceRunCtx = SourceCtx & { robots?: RobotsCache };

interface Spec<I extends object> {
  name: string;
  description: string;
  schema: z.ZodType<I>;
  discover(input: I, ctx: SourceRunCtx, now: Date): Promise<Candidate[]>;
}

const DAY_MS = 86_400_000;

const sinceDaysInput = z.number().int().min(1).max(365).optional();

const sinceOf = (days: number | undefined, fallback: number, now: Date): string =>
  new Date(now.getTime() - (days ?? fallback) * DAY_MS).toISOString();

function candidatesOfTenders(out: SourceRunOutput, ctx: SourceCtx): Candidate[] {
  const { filtered = 0, no_domain = 0, shared_host = 0 } = out.skipped ?? {};
  ctx.log(
    `tenders: ${out.candidates.length} parties, ${filtered} filtered, ${no_domain} without a domain, ${shared_host} on shared hosts`,
  );
  return out.candidates;
}

/** A source whose final answer was `status` reports its quota as exhausted until the time it named. */
async function quotaOnStatus<T>(tool: string, status: number, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    if (err instanceof SourceRefused && err.status === status) {
      throw new QuotaExhausted(toolCapability(tool), {
        retryAfter: err.retryAfter,
        reason: `HTTP ${status}`,
      });
    }
    throw err;
  }
}

const filtersInput = { filters: FiltersSchema.optional() };

function sourceTool<I extends object>(spec: Spec<I>): ToolFactory {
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
        filters: "filters" in parsed ? (parsed.filters as Filters | undefined) : undefined,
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
  sourceTool({
    name: "source.ted",
    description: "Lists the buyers and winners of EU tender notices on TED for chosen countries.",
    schema: SourceConfigSchemas.ted.extend({ sinceDays: sinceDaysInput }),
    discover: async (input, ctx, now) => {
      const out = await discoverTed(input, sinceOf(input.sinceDays, 30, now), ctx);
      return candidatesOfTenders(out, ctx);
    },
  }),
  sourceTool({
    name: "source.uk_fts",
    description: "Lists the buyers and suppliers of UK Find a Tender notices.",
    schema: TenderSelectionSchema.extend({ sinceDays: sinceDaysInput }),
    discover: async (input, ctx, now) => {
      const out = await quotaOnStatus("source.uk_fts", 429, () =>
        discoverUkFts(input, sinceOf(input.sinceDays, 7, now), ctx),
      );
      return candidatesOfTenders(out, ctx);
    },
  }),
  sourceTool({
    name: "source.uk_cf",
    description: "Lists the buyers and suppliers of UK Contracts Finder notices.",
    schema: TenderSelectionSchema.extend({ sinceDays: sinceDaysInput }),
    discover: async (input, ctx, now) => {
      const out = await quotaOnStatus("source.uk_cf", 403, () =>
        discoverUkCf(input, sinceOf(input.sinceDays, 7, now), ctx),
      );
      return candidatesOfTenders(out, ctx);
    },
  }),
];
