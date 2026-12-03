import { z } from "zod";
import { noNul } from "./accounts";

export const MCP_TOKEN_NAME_MAX = 60;

export const McpTokenNameSchema = z.string().trim().min(1).max(MCP_TOKEN_NAME_MAX).check(noNul);

/** A request to create a personal MCP token. */
export const NewMcpTokenSchema = z.object({ name: McpTokenNameSchema });
export type NewMcpToken = z.infer<typeof NewMcpTokenSchema>;

/** A personal MCP token as its owner lists it. */
export const McpTokenViewSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  createdAt: z.iso.datetime(),
  lastUsedAt: z.iso.datetime().nullable(),
});
export type McpTokenView = z.infer<typeof McpTokenViewSchema>;

/** A new personal MCP token with its secret, shown once. */
export const McpTokenCreatedSchema = McpTokenViewSchema.extend({ token: z.string() });
export type McpTokenCreated = z.infer<typeof McpTokenCreatedSchema>;
