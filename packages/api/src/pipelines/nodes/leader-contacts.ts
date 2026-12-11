import { z } from "zod";
import { mergeLeaderContacts } from "../../contacts/merge";
import { registerNodeType } from "../../engine";

const LeadersSchema = z.object({ items: z.array(z.unknown()) });
const LeaderSchema = z.object({
  name: z.string(),
  role: z.string().optional(),
  url: z.string().optional(),
});

registerNodeType(
  {
    type: "leader_contacts",
    label: "Contacts from leaders",
    configSchema: z.object({}),
    inPorts: ["in"],
    outPorts: () => ["out"],
    execution: "inline",
  },
  async (ctx) => {
    if (ctx.entity?.type !== "company") throw new Error("a run without a company has no contacts");
    const fact = (await ctx.view()).findings["fact.leaders"];
    if (!fact) return { ports: ["out"] };
    const items = LeadersSchema.safeParse(fact.value).data?.items ?? [];
    const leaders = items.flatMap((item) => {
      const leader = LeaderSchema.safeParse(item).data;
      return leader ? [{ ...leader, url: leader.url ?? fact.source.url }] : [];
    });
    await mergeLeaderContacts(ctx.tx, ctx.entity.id, leaders, ctx.now);
    return { ports: ["out"] };
  },
);
