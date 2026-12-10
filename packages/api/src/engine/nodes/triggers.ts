import { NodeIdSchema } from "@willy/shared/engine";
import { z } from "zod";
import { registerNodeType } from "../registry";

export const CronConfigSchema = z.object({
  everyMinutes: z.number().int().min(5).max(525_600),
  enabled: z.boolean(),
});

export const SubscribeConfigSchema = z.object({
  outputs: z
    .array(z.object({ pipelineId: z.uuid(), nodeId: NodeIdSchema }))
    .min(1)
    .max(50),
});

const trigger = <C>(type: string, label: string, configSchema: z.ZodType<C>) =>
  registerNodeType({
    type,
    label,
    configSchema,
    inPorts: [],
    outPorts: () => ["out"],
    execution: "trigger",
  });

trigger("click", "Click", z.object({}));
trigger("cron", "Schedule", CronConfigSchema);
trigger("subscribe", "Subscribe", SubscribeConfigSchema);
