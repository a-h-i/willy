import { CapabilityUnavailable, QuotaExhausted, type Tool, type ToolContext } from "@willy/harness";
import {
  type JsonSchema,
  type JsonValue,
  type StepResult,
  type ToolDeclaration,
  toolCapability,
} from "@willy/shared/engine";
import { z } from "zod";
import { cleanResult } from "./clean";
import type { FactoryDeps, ToolFactory } from "./deps";

interface ToolSpec<S extends z.ZodType> {
  name: string;
  description: string;
  schema: S;
  lane: ToolDeclaration["lane"];
  run(input: z.output<S>, ctx: ToolContext): Promise<StepResult>;
}

/** A side-effect-free tool whose declared input is the schema and whose run receives the parsed input. */
export function defineTool<S extends z.ZodType>(spec: ToolSpec<S>): Tool {
  return {
    declaration: {
      name: spec.name,
      version: "1",
      description: spec.description,
      inputSchema: z.toJSONSchema(spec.schema, { io: "input" }) as JsonSchema,
      sideEffect: false,
      lane: spec.lane,
    },
    run: async (input: JsonValue, ctx) =>
      cleanResult(await spec.run(spec.schema.parse(input), ctx), ctx.log),
  };
}

/** The binaries among `bins` that are not installed. */
async function missingBinaries(deps: FactoryDeps, bins: string[]): Promise<string[]> {
  const present = await Promise.all(bins.map((bin) => deps.probe(bin)));
  return bins.filter((_, i) => !present[i]);
}

const isMissingExecutable = (err: unknown): boolean =>
  err instanceof Error && (err as { code?: unknown }).code === "ENOENT";

/** Runs `call`; a binary that cannot be spawned makes the tool unavailable instead of failing the job. */
export async function withBinaries<T>(tool: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    if (isMissingExecutable(err)) {
      throw new CapabilityUnavailable(toolCapability(tool), "a required binary is not installed");
    }
    throw err;
  }
}

/** Runs `call`; an exhausted quota is reported on the tool's own capability. */
export async function quotaOf<T>(tool: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    if (err instanceof QuotaExhausted) throw new QuotaExhausted(toolCapability(tool), err.opts);
    throw err;
  }
}

/** A factory that makes the named tool only when every binary is installed. */
export const needing =
  (name: string, bins: string[], make: (deps: FactoryDeps) => Tool): ToolFactory =>
  async (deps) => {
    const missing = await missingBinaries(deps, bins);
    return missing.length === 0 ? make(deps) : { name, needs: missing.join(", ") };
  };
