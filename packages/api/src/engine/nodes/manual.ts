import { ManualRunInputSchema } from "@willy/shared/manual";
import { manualNode } from "@willy/shared/nodes";
import { registerNodeType } from "../registry";

const MAX_NEW = 500;

registerNodeType(
  manualNode,
  async ({ trigger, now }) => {
    if (trigger.kind !== "click") throw new Error("a manual node runs only on a click");
    const { rows } = ManualRunInputSchema.parse(trigger.input);
    const seenAt = now.toISOString();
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
