import { z } from "zod";
import { noNul } from "../accounts";
import { type Capability, CapabilitySchema } from "../capabilities";
import { FindingSchema, JsonValueSchema } from "./findings";
import { NodeIdSchema } from "./pipeline";

/** A JSON Schema document, as an object with its own OpenAPI shape; its rules are checked where it is compiled. */
export const JsonSchemaSchema = JsonValueSchema.pipe(z.record(z.string(), z.json())).meta({
  type: "object",
  additionalProperties: true,
});
export type JsonSchema = z.infer<typeof JsonSchemaSchema>;

/** A tool's name: lower case, starting with a letter. */
export const ToolNameSchema = z
  .string()
  .max(64)
  .regex(/^[a-z][a-z0-9_.-]*$/, "must be a lower-case tool name");

/** The capability a worker offers for a tool it declares. */
export const toolCapability = (name: string) => `tool:${name}`;

/** A tool a worker offers: its input schema, whether it acts on the world, and its lane. */
export const ToolDeclarationSchema = z.object({
  name: ToolNameSchema,
  version: z.string().min(1).max(50).check(noNul),
  description: z.string().min(1).max(2000).check(noNul),
  inputSchema: JsonSchemaSchema,
  sideEffect: z.boolean(),
  lane: z.enum(["deterministic", "metered_api"]),
});
export type ToolDeclaration = z.infer<typeof ToolDeclarationSchema>;

/** `llm:<provider>:<model>`, optionally ending in `:search`. */
export const ConnectorCapabilitySchema = CapabilitySchema.refine(
  (capability) => capability.startsWith("llm:") && capability.split(":").length >= 3,
  "must be llm:<provider>:<model>",
);
export type ConnectorCapability = z.infer<typeof ConnectorCapabilitySchema>;

/** The capability a worker offers for a model, or null when it is not a valid capability. */
export function modelCapability(provider: string, model: string): Capability | null {
  const kind = provider.toLowerCase();
  if (kind !== "ollama" && (model.includes(":") || model !== model.toLowerCase())) return null;
  const name = model.toLowerCase();
  const tagged = kind === "ollama" && !name.includes(":") ? `${name}:latest` : name;
  const cap = `llm:${kind}:${tagged}`;
  return CapabilitySchema.safeParse(cap).success ? cap : null;
}

const JsonPointerSchema = z
  .string()
  .regex(/^(\/([^~/]|~[01])*)*$/, "must be a JSON Pointer, such as /items/0/url");

/** Per entry, a finding kind and JSON Pointers into the LLM output; `each` maps an array item by item. */
export const FindingMapSchema = z
  .array(
    z.object({
      kind: FindingSchema.shape.kind,
      each: JsonPointerSchema.optional(),
      value: JsonPointerSchema,
      url: JsonPointerSchema,
      quote: JsonPointerSchema.optional(),
      /** Drops an item whose url, or whose quote, is not in the text the model was given. */
      fromPrompt: z.boolean().optional(),
      /** With `fromPrompt`, an array in the item whose entries each carry a `url`: an entry whose url is not in the given text is removed from the value with every markdown link to it, and the attempt fails when none is left. */
      cites: JsonPointerSchema.optional(),
      /** The value, an object, gains `searched`: whether the call searched the web first. */
      searched: z.literal(true).optional(),
    }),
  )
  .min(1)
  .max(50);
export type FindingMap = z.infer<typeof FindingMapSchema>;

export const StepCallSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("tool"), tool: ToolNameSchema, input: JsonValueSchema }),
  z.object({
    kind: z.literal("llm"),
    connectors: z.array(ConnectorCapabilitySchema).min(1),
    system: z.string(),
    prompt: z.string(),
    outputSchema: JsonSchemaSchema,
    findingMap: FindingMapSchema,
  }),
]);
export type StepCall = z.infer<typeof StepCallSchema>;

/** The payload of a `step` job: the run, the node, and the tool or model call to make. */
export const StepJobPayloadSchema = z.object({
  runId: z.uuid(),
  nodeId: NodeIdSchema,
  call: StepCallSchema,
});
export type StepJobPayload = z.infer<typeof StepJobPayloadSchema>;

/** A JSON Schema compiled to a validator, or why zod cannot compile it. */
export function compileJsonSchema(
  schema: JsonSchema,
): { ok: true; schema: z.ZodType } | { ok: false; error: string } {
  try {
    return { ok: true, schema: z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
