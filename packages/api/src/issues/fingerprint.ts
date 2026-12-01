import { createHash } from "node:crypto";
import type { IssueSource } from "@willy/shared";

const MAX_NORMALISED = 200;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const URL_PATTERN = /[a-z][a-z0-9+.-]*:\/\/\S+/g;
const HOST =
  /\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}\b(?!\.?[\w-]|\(|\s+is\s+(?:not\s+(?:a\s+function|iterable|defined)|undefined|null)\b)/g;
const HEX_RUN = /[0-9a-f]{8,}/g;
const DIGIT_RUN = /\d+/g;

/** The message's first line. */
export function firstLine(message: string): string {
  return message.split(/\r?\n/, 1)[0] ?? "";
}

/** The first line with ids, urls, host names (not code identifiers such as `x.map(` or `x.map is not a function`), hex and digit runs replaced and whitespace collapsed, cut at 200 chars. */
export function normaliseMessage(message: string): string {
  return firstLine(message)
    .toLowerCase()
    .replace(UUID, "<id>")
    .replace(URL_PATTERN, "<url>")
    .replace(HOST, "<host>")
    .replace(HEX_RUN, (run) => (/^\d+$/.test(run) ? run : "<hex>"))
    .replace(DIGIT_RUN, "<n>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_NORMALISED);
}

/** The first 32 hex chars of SHA-256 over the source, kind, scope and normalised message. */
export function fingerprint(
  source: IssueSource,
  kind: string,
  scope: string,
  message: string,
): string {
  return createHash("sha256")
    .update(JSON.stringify([source, kind, scope, normaliseMessage(message)]))
    .digest("hex")
    .slice(0, 32);
}
