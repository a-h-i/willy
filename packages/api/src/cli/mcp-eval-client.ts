import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

type Fetch = (url: URL | string, init?: RequestInit) => Promise<Response>;

/** A v2 client in its default legacy mode (the 2025 `initialize` handshake) connected to willy's `/mcp` with the token. */
export async function connectLegacy(mcpUrl: string, token: string, fetch?: Fetch): Promise<Client> {
  const client = new Client({ name: "willy-eval", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    ...(fetch ? { fetch } : {}),
  });
  await client.connect(transport);
  return client;
}

/** Calls a tool and parses its one text block as JSON. */
export async function callJson(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; body: Record<string, unknown> }> {
  const result = await client.callTool({ name, arguments: args });
  const block = (result.content as { type: string; text?: string }[])[0];
  return { isError: result.isError === true, body: JSON.parse(block?.text ?? "{}") };
}
