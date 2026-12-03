const WILLY = "mcp__willy__";

export interface ToolCall {
  name: string;
  input: unknown;
}

/** A willy tool's result, by its short name. */
export interface ToolResult {
  name: string;
  text: string;
  isError: boolean;
}

export interface RunStats {
  finalText: string;
  toolCalls: ToolCall[];
  results: ToolResult[];
  willyCalls: number;
  toolSearchCalls: number;
  charsRead: number;
  tokensRead: number;
  inputTokens: number;
  errors: number;
  durationMs: number;
  isError: boolean;
  /** Whether the init event listed willy as connected; null when the stream has no init event. */
  willyConnected: boolean | null;
  /** Whether the init event listed ToolSearch among the tools; null when the stream has no init event. */
  toolSearchLoaded: boolean | null;
}

type Block = {
  type?: string;
  id?: string;
  name?: string;
  input?: unknown;
  text?: string;
  tool_use_id?: string;
  is_error?: boolean;
  content?: string | { type?: string; text?: string }[];
};

type Usage = {
  input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
};

type Event = {
  type?: string;
  message?: { content?: Block[] | string };
  result?: string;
  is_error?: boolean;
  duration_ms?: number;
  usage?: Usage;
  subtype?: string;
  mcp_servers?: { name?: string; status?: string }[];
  tools?: string[];
};

const textOf = (content: Block["content"]): string =>
  typeof content === "string" ? content : (content ?? []).map((c) => c.text ?? "").join("");

const blocks = (event: Event): Block[] =>
  Array.isArray(event.message?.content) ? event.message.content : [];

/** The counts of one `claude -p --output-format stream-json` run; lines that are not JSON are skipped. */
export function parseStream(text: string): RunStats {
  const toolCalls: ToolCall[] = [];
  const results: ToolResult[] = [];
  const names = new Map<string, string>();
  let lastText = "";
  let final: Event | undefined;
  let errors = 0;
  let willyConnected: boolean | null = null;
  let toolSearchLoaded: boolean | null = null;
  for (const line of text.split("\n")) {
    let event: Event;
    try {
      event = JSON.parse(line) as Event;
    } catch {
      continue;
    }
    if (event.type === "result") final = event;
    if (event.type === "system" && event.subtype === "init") {
      willyConnected = (event.mcp_servers ?? []).some(
        (m) => m.name === "willy" && m.status === "connected",
      );
      toolSearchLoaded = (event.tools ?? []).includes("ToolSearch");
    }
    for (const block of blocks(event)) {
      if (event.type === "assistant" && block.type === "tool_use" && block.name) {
        toolCalls.push({ name: block.name, input: block.input });
        if (block.id) names.set(block.id, block.name);
      } else if (event.type === "assistant" && block.type === "text" && block.text) {
        lastText = block.text;
      } else if (event.type === "user" && block.type === "tool_result") {
        const name = names.get(block.tool_use_id ?? "") ?? "";
        const isError = block.is_error === true;
        if (isError) errors += 1;
        if (name.startsWith(WILLY)) {
          results.push({ name: name.slice(WILLY.length), text: textOf(block.content), isError });
        }
      }
    }
  }
  const usage = final?.usage ?? {};
  const charsRead = results.reduce((sum, r) => sum + r.text.length, 0);
  return {
    finalText: final?.result ?? lastText,
    toolCalls,
    results,
    willyCalls: toolCalls.filter((c) => c.name.startsWith(WILLY)).length,
    toolSearchCalls: toolCalls.filter((c) => c.name === "ToolSearch").length,
    charsRead,
    tokensRead: Math.round(charsRead / 4),
    inputTokens:
      (usage.input_tokens ?? 0) +
      (usage.cache_creation_input_tokens ?? 0) +
      (usage.cache_read_input_tokens ?? 0),
    errors,
    durationMs: final?.duration_ms ?? 0,
    isError: final?.is_error === true,
    willyConnected,
    toolSearchLoaded,
  };
}
