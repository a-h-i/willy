import type { JsonValue } from "@willy/shared/engine";
import { errorMessage } from "@willy/shared/log";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { pipelineVersions } from "../../db/schema";
import { broadcast } from "../../live/touch";
import { type CelContext, celContext, checkExpression, evaluate } from "../cel";
import { registerNodeType } from "../registry";

/** The largest payload a broadcast carries, in bytes of JSON. */
export const MAX_PAYLOAD_BYTES = 64 * 1024;

const ConfigSchema = z
  .object({
    subject: z
      .string()
      .regex(
        /^[a-z0-9_-]+(\.[a-z0-9_-]+){0,7}$/,
        "use up to 8 dot-separated parts of a-z, 0-9, _ and -",
      ),
    payload: z.string().min(1).max(2000).optional(),
  })
  .superRefine(({ payload }, ctx) => {
    if (payload === undefined) return;
    const checked = checkExpression(payload);
    if (!checked.ok) ctx.addIssue({ code: "custom", path: ["payload"], message: checked.message });
  });

/** Evaluates the payload expression; an error names the payload. */
function evaluatePayload(expr: string, context: CelContext): JsonValue {
  try {
    return evaluate(expr, context);
  } catch (err) {
    throw new Error(`payload: ${errorMessage(err)}`);
  }
}

registerNodeType(
  {
    type: "broadcast",
    label: "Broadcast",
    configSchema: ConfigSchema,
    inPorts: ["in"],
    outPorts: () => ["out"],
    execution: "inline",
  },
  async (ctx) => {
    const { subject, payload: expr } = ctx.node.config;
    const payload = expr === undefined ? null : evaluatePayload(expr, await celContext(ctx));
    if (Buffer.byteLength(JSON.stringify(payload)) > MAX_PAYLOAD_BYTES) {
      throw new Error("the payload is over 64 KiB");
    }
    const [version] = await ctx.tx
      .select({ version: pipelineVersions.version })
      .from(pipelineVersions)
      .where(eq(pipelineVersions.id, ctx.run.versionId));
    if (!version) throw new Error(`pipeline version ${ctx.run.versionId} not found`);
    broadcast(ctx.tx, {
      subject,
      data: {
        pipeline: { id: ctx.run.pipelineId, version: version.version },
        run: ctx.run.id,
        node: ctx.node.id,
        entity: ctx.entity ? { type: ctx.entity.type, id: ctx.entity.id } : null,
        payload,
        at: ctx.now.toISOString(),
      },
    });
    return { ports: ["out"] };
  },
);
