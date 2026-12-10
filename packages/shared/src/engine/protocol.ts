import { z } from "zod";
import { noNul } from "../accounts";
import { CapabilitySchema } from "../capabilities";
import { IssueLevelSchema } from "../issues";
import { ConnectorCapabilitySchema, ToolDeclarationSchema, toolCapability } from "./steps";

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
  want: z.array(CapabilitySchema).min(1).max(1000),
  with: z.array(CapabilitySchema).max(1000).default([]),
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

export const ClaimedJobSchema = z.object({
  id: z.uuid(),
  type: z.string(),
  payload: z.unknown(),
  leaseToken: z.uuid(),
  leaseExpiresAt: z.iso.datetime(),
  leaseSeconds: z.number().int().positive(),
  attempt: z.number().int(),
  connector: ConnectorCapabilitySchema.optional(),
});
export type ClaimedJob = z.infer<typeof ClaimedJobSchema>;

export const ResultRequestSchema = z.object({ leaseToken: z.uuid(), result: z.unknown() });
export type ResultRequest = z.infer<typeof ResultRequestSchema>;

/** An attempt's failure; `retryAt` asks for the retry no sooner than then, and `final` ends the job with no retry. */
export const FailRequestSchema = z.object({
  leaseToken: z.uuid(),
  error: z.string().max(2000),
  retryAt: z.iso.datetime().optional(),
  final: z.boolean().optional(),
});
export type FailRequest = z.infer<typeof FailRequestSchema>;

export const ReleaseRequestSchema = z.object({
  leaseToken: z.uuid(),
  reason: z.string().trim().min(1).max(200).check(noNul),
});
export type ReleaseRequest = z.infer<typeof ReleaseRequestSchema>;

export const WORKER_REPORT_MAX_MESSAGE = 500;

export const WorkerReportKindSchema = z.enum([
  "tool_missing",
  "llm_unreachable",
  "no_llm_models",
  "quota_exhausted",
  "capability_unavailable",
]);
export type WorkerReportKind = z.infer<typeof WorkerReportKindSchema>;

/** A problem a worker found about itself, sent to the API with its token. */
export const WorkerReportSchema = z.object({
  level: IssueLevelSchema,
  kind: WorkerReportKindSchema,
  capability: CapabilitySchema.optional(),
  message: z.string().trim().min(1).max(WORKER_REPORT_MAX_MESSAGE),
});
export type WorkerReport = z.infer<typeof WorkerReportSchema>;
