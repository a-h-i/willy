import { ManualRunInputSchema } from "@willy/shared/manual";
import { z } from "zod";
import { registerNodeType } from "../registry";

const MAX_NEW = 500;

registerNodeType(
  {
    type: "manual",
    label: "Manual",
    configSchema: z.object({}),
    inPorts: ["in"],
    outPorts: () => ["out"],
    execution: "inline",
  },
  async ({ trigger }) => {
    if (trigger.kind !== "click") throw new Error("a manual node runs only on a click");
    const { rows } = ManualRunInputSchema.parse(trigger.input);
    const seenAt = new Date().toISOString();
    const entities = rows.map(({ domain, name }) => ({
      type: "company" as const,
      domain,
      ...(name === undefined ? {} : { name }),
      findings: [
        {
          kind: "source.manual",
          value: { addedBy: trigger.userId },
          source: { url: `https://${domain}` },
          seenAt,
        },
      ],
    }));
    return { ports: ["out"], entities };
  },
  { emits: true, source: { maxNew: () => MAX_NEW, skipKnownFindings: true } },
);
