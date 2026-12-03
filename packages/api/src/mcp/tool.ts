import type { CallToolResult } from "@modelcontextprotocol/server";
import type { Logger } from "@willy/shared/log";
import type { z } from "zod";
import type { Db } from "../db/client";
import type { McpActor } from "../users/mcp-tokens";

/** What a tool handler works with: the database, who calls through which token, the call's time and a logger. */
export type ToolContext = { db: Db; actor: McpActor; now: Date; logger: Logger };

export interface McpTool<I extends z.ZodObject = z.ZodObject> {
  name: string;
  title: string;
  description: string;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: false;
  };
  input: I;
  example: z.input<I>;
  handler: (args: z.output<I>, ctx: ToolContext) => Promise<CallToolResult>;
}

export const defineTool = <I extends z.ZodObject>(tool: McpTool<I>): McpTool<I> => tool;

/** The annotations of a tool that only reads. */
export const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;
