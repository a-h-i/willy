import type { Tool } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { McpTool } from "./tool";
import { decideApprovalTool, listApprovalsTool } from "./tools/approvals";
import { saveContacts } from "./tools/contacts";
import { getLeadContext } from "./tools/context";
import { getDrafts } from "./tools/drafts";
import { saveDrafts } from "./tools/drafts-write";
import { getFull } from "./tools/full";
import { getLeadBrief, getReadyLeads } from "./tools/leads";
import { getOffer, getServiceDetails } from "./tools/offer";
import {
  saveCustomerProfiles,
  saveServices,
  setServiceStates,
  setWhoWeAre,
} from "./tools/offer-write";

export { defineTool, type McpTool, READ_ONLY, type ToolContext } from "./tool";

/** willy's tools in design §7.3's table order. */
export const TOOLS: McpTool[] = [
  getReadyLeads,
  getLeadBrief,
  getLeadContext,
  getFull,
  getDrafts,
  getOffer,
  getServiceDetails,
  saveDrafts,
  setWhoWeAre,
  saveServices,
  setServiceStates,
  saveCustomerProfiles,
  saveContacts,
  listApprovalsTool,
  decideApprovalTool,
] as McpTool[];

/** A tool as `tools/list` advertises it. */
export function listedTool(tool: McpTool): Tool {
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: z.toJSONSchema(tool.input, { io: "input" }) as Tool["inputSchema"],
    annotations: { title: tool.title, ...tool.annotations },
  };
}
