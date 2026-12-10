import { z } from "zod";
import { noNul } from "../accounts";
import { CapabilitySchema } from "../capabilities";
import { ToolDeclarationSchema, toolCapability } from "./steps";

/** The worker protocol version of the engine: identify declares tools instead of prompts. */
export const ENGINE_PROTOCOL_VERSION = 3;

/** A worker lane as identified: its resolved limit and the capabilities it serves. */
export const SessionLaneSchema = z.object({
  lane: z.string().regex(/^[a-z_]+$/),
  limit: z.number().int().min(0),
  capabilities: z.array(CapabilitySchema).max(1000),
});
export type SessionLane = z.infer<typeof SessionLaneSchema>;

const IdentifyShapeSchema = z.object({
  protocolVersion: z.number().int().min(1),
  buildVersion: z.string().min(1).max(50).check(noNul),
  instance: z.string().min(1).max(100).check(noNul),
  capabilities: z.array(CapabilitySchema).max(1000),
  lanes: z.array(SessionLaneSchema).max(8),
  tools: z.array(ToolDeclarationSchema).max(500),
});
type IdentifyShape = z.infer<typeof IdentifyShapeSchema>;

/** Checks lane names and capabilities; returns the lane each capability sits in. */
function checkLanes(identify: IdentifyShape, ctx: z.RefinementCtx): Map<string, string> {
  const declared = new Set(identify.capabilities);
  const names = new Set<string>();
  const laneOf = new Map<string, string>();
  identify.lanes.forEach(({ lane, capabilities }, i) => {
    if (names.has(lane)) {
      ctx.addIssue({ code: "custom", path: ["lanes", i, "lane"], message: "duplicate lane" });
    }
    names.add(lane);
    capabilities.forEach((capability, j) => {
      const path = ["lanes", i, "capabilities", j];
      if (!declared.has(capability)) {
        ctx.addIssue({ code: "custom", path, message: "capability not declared" });
      }
      const other = laneOf.get(capability);
      if (capabilities.indexOf(capability) !== j) {
        ctx.addIssue({ code: "custom", path, message: "duplicate capability" });
      } else if (other !== undefined && other !== lane) {
        ctx.addIssue({ code: "custom", path, message: `capability also in lane ${other}` });
      }
      laneOf.set(capability, lane);
    });
  });
  return laneOf;
}

function checkTools(identify: IdentifyShape, laneOf: Map<string, string>, ctx: z.RefinementCtx) {
  const declared = new Set(identify.capabilities);
  const names = new Set<string>();
  identify.tools.forEach(({ name, lane }, i) => {
    const capability = toolCapability(name);
    if (names.has(name)) {
      ctx.addIssue({ code: "custom", path: ["tools", i, "name"], message: "duplicate tool" });
    } else if (!declared.has(capability)) {
      const message = `capability ${capability} not declared`;
      ctx.addIssue({ code: "custom", path: ["tools", i, "name"], message });
    }
    names.add(name);
    const sitsIn = laneOf.get(capability);
    if (sitsIn !== undefined && sitsIn !== lane) {
      const message = `tool sits in lane ${sitsIn}`;
      ctx.addIssue({ code: "custom", path: ["tools", i, "lane"], message });
    }
  });
  identify.capabilities.forEach((capability, j) => {
    if (capability.startsWith("tool:") && !names.has(capability.slice("tool:".length))) {
      ctx.addIssue({ code: "custom", path: ["capabilities", j], message: "no tool declaration" });
    }
  });
}

/** A worker's identify request in protocol v3: its capabilities, lanes and declared tools. */
export const IdentifyRequestSchema = IdentifyShapeSchema.superRefine((identify, ctx) => {
  checkTools(identify, checkLanes(identify, ctx), ctx);
});
export type IdentifyRequest = z.infer<typeof IdentifyRequestSchema>;
