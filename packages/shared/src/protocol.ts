import { z } from "zod";
import { noNul } from "./accounts";
import { CapabilitySchema } from "./capabilities";
import { SessionLaneSchema } from "./engine/protocol";
import { BasePromptSchema } from "./llm";

/** The worker protocol version this API serves. */
export const WORKER_PROTOCOL_VERSION = 2;

/** The base prompts a worker serves, one per task. */
export const BasePromptsSchema = z
  .array(BasePromptSchema)
  .max(10)
  .refine((ps) => new Set(ps.map((p) => p.task)).size === ps.length, "duplicate task");

export const IdentifyRequestSchema = z
  .object({
    protocolVersion: z.number().int().min(1),
    buildVersion: z.string().min(1).max(50).check(noNul),
    instance: z.string().min(1).max(100).check(noNul),
    capabilities: z.array(CapabilitySchema).max(500),
    lanes: z.array(SessionLaneSchema).max(8),
    prompts: BasePromptsSchema,
  })
  .superRefine((identify, ctx) => {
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
  });
export type IdentifyRequest = z.infer<typeof IdentifyRequestSchema>;
