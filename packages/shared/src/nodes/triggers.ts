import { z } from "zod";
import { NodeIdSchema, type NodeTypeDefinition } from "../engine/pipeline";

export const CronConfigSchema = z.object({
  everyMinutes: z.number().int().min(5).max(525_600),
  enabled: z.boolean(),
});

const OutputNodeIdSchema = z
  .string()
  .min(1, { error: "Choose a node", abort: true })
  .pipe(NodeIdSchema);

export const SubscribeConfigSchema = z.object({
  outputs: z
    .array(z.object({ pipelineId: z.uuid(), nodeId: OutputNodeIdSchema }))
    .min(1)
    .max(50)
    .meta({ editor: "outputs" }),
});

const trigger = <C>(
  type: string,
  label: string,
  configSchema: z.ZodType<C>,
): NodeTypeDefinition<C> => ({
  type,
  label,
  configSchema,
  inPorts: [],
  outPorts: () => ["out"],
  execution: "trigger",
});

export const clickNode = trigger("click", "Click", z.object({}));
export const cronNode = trigger("cron", "Schedule", CronConfigSchema);
export const subscribeNode = trigger("subscribe", "Subscribe", SubscribeConfigSchema);
