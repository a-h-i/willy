import { z } from "zod";
import type { NodeTypeDefinition } from "../engine/pipeline";

export const leaderContactsNode: NodeTypeDefinition<Record<string, never>> = {
  type: "leader_contacts",
  label: "Contacts from leaders",
  configSchema: z.object({}),
  inPorts: ["in"],
  outPorts: () => ["out"],
  execution: "inline",
};
