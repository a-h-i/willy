import { z } from "zod";
import type { NodeTypeDefinition } from "../engine/pipeline";

export const ApprovalConfigSchema = z.object({ question: z.string().trim().min(1).max(500) });

export const approvalNode: NodeTypeDefinition<z.infer<typeof ApprovalConfigSchema>> = {
  type: "approval",
  label: "Approval",
  configSchema: ApprovalConfigSchema,
  inPorts: ["in"],
  outPorts: () => ["approved", "rejected"],
  execution: "wait",
};
