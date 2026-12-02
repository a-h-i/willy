import { z } from "zod";
import { noNul } from "./accounts";
import { CapabilitySchema } from "./capabilities";
import { BasePromptSchema } from "./llm";

/** The worker protocol version this API serves. */
export const WORKER_PROTOCOL_VERSION = 1;

/** The base prompts a worker serves, one per task. */
export const BasePromptsSchema = z
  .array(BasePromptSchema)
  .max(10)
  .refine((ps) => new Set(ps.map((p) => p.task)).size === ps.length, "duplicate task");

/** A worker lane as identified: its resolved limit and the capabilities it serves. */
export const SessionLaneSchema = z.object({
  lane: z.string().regex(/^[a-z_]+$/),
  limit: z.number().int().min(0),
  capabilities: z.array(CapabilitySchema).max(500),
});
export type SessionLane = z.infer<typeof SessionLaneSchema>;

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

export const IdentifyResponseSchema = z.object({
  sessionId: z.uuid(),
  protocolVersion: z.number().int(),
  heartbeatSeconds: z.number().int().positive(),
  leaseSeconds: z.number().int().positive(),
  expiresAt: z.iso.datetime(),
});
export type IdentifyResponse = z.infer<typeof IdentifyResponseSchema>;

export const UnsupportedVersionSchema = z.object({
  error: z.literal("unsupported_version"),
  supported: z.array(z.number().int()),
});

/** The header that names the session on `/jobs/{id}/…` routes. */
export const SESSION_HEADER = "Willy-Session";

export const ClaimRequestSchema = z.object({
  want: z.array(CapabilitySchema).min(1).max(500),
  with: z.array(CapabilitySchema).max(500).default([]),
  max: z.number().int().min(1).max(100),
  waitSeconds: z.number().int().min(0).max(30),
});
export type ClaimRequest = z.infer<typeof ClaimRequestSchema>;

export const HeldLeaseSchema = z.object({ jobId: z.uuid(), leaseToken: z.uuid() });
export type HeldLease = z.infer<typeof HeldLeaseSchema>;

export const HeartbeatResponseSchema = z.object({
  expiresAt: z.iso.datetime(),
  heartbeatSeconds: z.number().int().positive(),
  leaseSeconds: z.number().int().positive(),
  held: z.array(HeldLeaseSchema),
});
export type HeartbeatResponse = z.infer<typeof HeartbeatResponseSchema>;

export const WrongPhaseSchema = z.object({
  error: z.literal("wrong_phase"),
  current_phase: z.literal("identification"),
});

export const UndeclaredCapabilitySchema = z.object({
  error: z.literal("undeclared_capability"),
  capabilities: z.array(CapabilitySchema),
});
