import { z } from "zod";
import { checkCondition } from "../cel";
import { FindingKindSchema } from "../engine/findings";
import type { NodeTypeDefinition } from "../engine/pipeline";

const Days = z.number().int().min(1).max(3650);

/** A span of days a time must fall inside (`withinDays`) or outside (`olderThanDays`). */
export const IntakeWindowSchema = z.object({
  withinDays: Days.optional(),
  olderThanDays: Days.optional(),
});
export type IntakeWindow = z.infer<typeof IntakeWindowSchema>;

export const IntakeConfigSchema = z
  .object({
    finding: z.object({ kind: FindingKindSchema, ...IntakeWindowSchema.shape }).optional(),
    changedSinceEmitted: FindingKindSchema.optional(),
    storedAfterRunOf: z.object({ kind: FindingKindSchema, runOf: FindingKindSchema }).optional(),
    notEmittedWithinDays: Days.optional(),
    created: IntakeWindowSchema.optional(),
    modified: IntakeWindowSchema.optional(),
    condition: z.string().min(1).max(2000).meta({ editor: "condition" }).optional(),
    limit: z.number().int().min(1).max(200),
  })
  .superRefine(({ condition }, ctx) => {
    if (condition === undefined) return;
    const checked = checkCondition(condition);
    if (!checked.ok)
      ctx.addIssue({ code: "custom", path: ["condition"], message: checked.message });
  });
export type IntakeConfig = z.infer<typeof IntakeConfigSchema>;

export const intakeNode: NodeTypeDefinition<IntakeConfig> = {
  type: "intake",
  label: "Intake",
  configSchema: IntakeConfigSchema,
  inPorts: ["in"],
  outPorts: () => ["out"],
  execution: "inline",
};
