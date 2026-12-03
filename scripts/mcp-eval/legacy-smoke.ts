import { callJson, connectLegacy } from "../../packages/api/src/cli/mcp-eval-client";

type Fetch = (url: URL | string, init?: RequestInit) => Promise<Response>;

/** Connects with the v2 client's default legacy handshake, lists the tools and calls `get_offer`; throws unless the negotiated revision is a 2025 one. */
export async function legacySmoke(mcpUrl: string, token: string, fetch?: Fetch) {
  const client = await connectLegacy(mcpUrl, token, fetch);
  try {
    const protocolVersion = client.getNegotiatedProtocolVersion() ?? "";
    if (!/^2025-/.test(protocolVersion)) {
      throw new Error(`expected a 2025 protocol revision, negotiated "${protocolVersion}"`);
    }
    const tools = (await client.listTools()).tools.map((t) => t.name);
    const offer = await callJson(client, "get_offer", {});
    return { protocolVersion, tools, offerOk: !offer.isError && "services" in offer.body };
  } finally {
    await client.close();
  }
}

if (import.meta.main) {
  const base = process.env.WILLY_EVAL_URL;
  const token = process.env.WILLY_EVAL_TOKEN;
  if (!base || !token) {
    console.error(
      "usage: WILLY_EVAL_URL=<api url> WILLY_EVAL_TOKEN=<token> bun scripts/mcp-eval/legacy-smoke.ts",
    );
    process.exit(1);
  }
  const result = await legacySmoke(`${base}/mcp`, token);
  console.log(
    `revision ${result.protocolVersion}; ${result.tools.length} tools: ${result.tools.join(", ")}; get_offer ${result.offerOk ? "ok" : "FAILED"}`,
  );
  process.exit(result.offerOk ? 0 : 1);
}
