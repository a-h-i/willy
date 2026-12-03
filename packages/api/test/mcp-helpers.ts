import { expect } from "bun:test";

type App = {
  request: (input: Request | string, init?: RequestInit) => Response | Promise<Response>;
};

/** The legacy-era protocol revision the raw helpers speak. */
export const LEGACY_REVISION = "2025-11-25";

/** The result budget of every MCP tool call, in characters of compact JSON. */
export const RESULT_BUDGET = 40_000;

type RpcMessage = {
  jsonrpc: "2.0";
  id?: number | string;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
};

/** The JSON-RPC message of a response, from a JSON body or the first SSE `data:` frame. */
async function messageOf(res: Response): Promise<RpcMessage | null> {
  const text = await res.text();
  if (text === "") return null;
  if (!(res.headers.get("content-type") ?? "").includes("text/event-stream")) {
    return JSON.parse(text) as RpcMessage;
  }
  const data = text.split("\n").find((line) => line.startsWith("data:"));
  return data ? (JSON.parse(data.slice("data:".length)) as RpcMessage) : null;
}

let nextId = 1;

/** Sends one legacy-era JSON-RPC request to `/mcp` with the token, as a 2025-11-25 client does. */
export async function mcpRpc(
  app: App,
  token: string | null,
  method: string,
  params: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) {
  const res = await app.request("/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": LEGACY_REVISION,
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
  });
  return { status: res.status, headers: res.headers, message: await messageOf(res) };
}

export type ToolCall = { isError: boolean; body: Record<string, unknown>; text: string };

/** Calls a tool over the legacy era and parses its one text block as JSON. */
export async function callTool(
  app: App,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolCall> {
  const { status, message } = await mcpRpc(app, token, "tools/call", { name, arguments: args });
  expect(status).toBe(200);
  expect(message?.error).toBeUndefined();
  const result = message?.result as {
    isError?: boolean;
    content: { type: string; text: string }[];
  };
  expect(result.content).toHaveLength(1);
  const text = result.content[0]?.text ?? "";
  return { isError: result.isError === true, body: JSON.parse(text), text };
}

/** Fails unless the call's compact JSON text fits the result budget. */
export function expectWithinBudget(result: ToolCall): void {
  expect(result.text.length).toBeLessThanOrEqual(RESULT_BUDGET);
}
