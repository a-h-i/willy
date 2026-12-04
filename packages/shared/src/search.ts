import { truncate } from "./text";

/** The longest query a flow queues: DeepSeek's 128 characters less the 17 of ` after:YYYY-MM-DD`. */
export const MAX_SEARCH_QUERY = 111;

/** `"<name>" <rest>` within `MAX_SEARCH_QUERY`, the name without double quotes and cut first; only `rest`, cut, when no name fits. */
export function webSearchQuery(name: string, rest: string): string {
  const cleaned = name.replaceAll('"', "").trim();
  const room = MAX_SEARCH_QUERY - rest.length - 3;
  const quoted = room > 0 ? truncate(cleaned, room).trimEnd() : "";
  return quoted ? `"${quoted}" ${rest}` : truncate(rest, MAX_SEARCH_QUERY);
}

/** The web search for a company's facts: its name, its domain and what to look for. */
export function companySearchQuery(name: string, domain: string): string {
  return webSearchQuery(name, `${domain} company employees headquarters founded`);
}
