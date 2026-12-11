import { type CelContext, evaluate } from "@willy/shared/cel";
import type { JsonValue } from "@willy/shared/engine";
import { errorMessage } from "@willy/shared/log";
import { broadcastNode } from "@willy/shared/nodes";
import { eq } from "drizzle-orm";
import { pipelineVersions } from "../../db/schema";
import { broadcast } from "../../live/touch";
import { celContext } from "../cel";
import { registerNodeType } from "../registry";

/** The largest payload a broadcast carries, in bytes of JSON. */
export const MAX_PAYLOAD_BYTES = 64 * 1024;

/** Evaluates the payload expression; an error names the payload. */
function evaluatePayload(expr: string, context: CelContext): JsonValue {
  try {
    return evaluate(expr, context);
  } catch (err) {
    throw new Error(`payload: ${errorMessage(err)}`);
  }
}

registerNodeType(broadcastNode, async (ctx) => {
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
});
