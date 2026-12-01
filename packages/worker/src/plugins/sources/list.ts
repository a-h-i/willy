import type { Candidate, CandidateFacts, SourceConfig } from "@willy/shared";
import { candidate, fetchOk, normaliseUrl, type SourceCtx } from "./common";
import { resolveEuropeanRemote } from "./europeanremote";

interface Cell {
  text: string;
  link: string | null;
}

const LINK = /\[([^\]]*)\]\(\s*([^)\s]+)[^)]*\)/g;

function toCell(raw: string): Cell {
  let link: string | null = null;
  const text = raw
    .replace(LINK, (_m, t: string, u: string) => {
      link ??= u;
      return t;
    })
    .trim();
  return { text, link };
}

function splitPipes(line: string): string[] {
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "\\" && line[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (ch === "|") {
      cells.push(cur);
      cur = "";
    } else cur += ch;
  }
  cells.push(cur);
  if (line.trimStart().startsWith("|")) cells.shift();
  if (line.trimEnd().endsWith("|") && !line.trimEnd().endsWith("\\|")) cells.pop();
  return cells;
}

const SEPARATOR_CELL = /^:?-+:?$/;

function isSeparatorRow(line: string): boolean {
  const cells = splitPipes(line);
  return cells.length > 0 && cells.every((c) => SEPARATOR_CELL.test(c.trim()));
}

/** Rows of the first GFM pipe table, header first. */
export function parseMarkdownTable(text: string): string[][] {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i + 1 < lines.length; i++) {
    const header = lines[i] ?? "";
    if (!header.includes("|") || !isSeparatorRow(lines[i + 1] ?? "")) continue;
    const rows = [splitPipes(header)];
    for (let j = i + 2; j < lines.length && (lines[j] ?? "").includes("|"); j++) {
      rows.push(splitPipes(lines[j] ?? ""));
    }
    return rows;
  }
  throw new Error("no markdown table found in the list document");
}

/** RFC 4180 rows, with quoted fields, doubled quotes and embedded newlines. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const body = text.replace(/^﻿/, "");
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quoted) {
      if (ch === '"' && body[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && body[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += ch;
  }
  if (quoted) throw new Error("CSV ends inside a quoted field");
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

export async function discoverList(
  config: SourceConfig<"list">,
  ctx: SourceCtx,
): Promise<Candidate[]> {
  const body = await (await fetchOk(config.url, ctx)).text();
  const rows = config.format === "markdown" ? parseMarkdownTable(body) : parseCsv(body);
  const [headerRow, ...dataRows] = rows;
  if (!headerRow) throw new Error("the list document has no header row");
  const headers = headerRow.map((h) => toCell(h).text.toLowerCase());
  const indexOf = (column: string): number => {
    const idx = headers.indexOf(column.trim().toLowerCase());
    if (idx < 0) throw new Error(`column "${column}" not found in the list header`);
    return idx;
  };
  const nameIdx = indexOf(config.columns.name);
  const domainIdx = indexOf(config.columns.domain);
  const countryIdx = config.columns.country ? indexOf(config.columns.country) : null;
  const tagsIdx = config.columns.tags ? indexOf(config.columns.tags) : null;
  const statusIdx = config.columns.status ? indexOf(config.columns.status) : null;
  const extras = config.extraColumns.map((c) => [c.trim(), indexOf(c)] as const);

  const cellAt = (row: string[], idx: number): Cell => toCell(row[idx] ?? "");
  const out: Candidate[] = [];
  for (const row of dataRows) {
    const name = cellAt(row, nameIdx).text;
    if (!name) continue;
    const domainCell = cellAt(row, domainIdx);
    let url = normaliseUrl(domainCell.link ?? "") ?? normaliseUrl(domainCell.text);
    if (config.resolver === "europeanremote" && url) {
      url = await resolveEuropeanRemote(url, ctx);
    }
    const facts: CandidateFacts = {};
    const country = countryIdx === null ? "" : cellAt(row, countryIdx).text;
    if (country) facts.country = country;
    const status = (statusIdx === null ? "" : cellAt(row, statusIdx).text).toLowerCase();
    if (status) facts.status = status;
    const tags = (tagsIdx === null ? "" : cellAt(row, tagsIdx).text)
      .split(/[,;]/)
      .map((t) => t.trim())
      .filter(Boolean);
    if (tags.length) facts.tags = tags;
    const extra: Record<string, string> = {};
    for (const [label, idx] of extras) {
      const value = cellAt(row, idx).text;
      if (value) extra[label] = value;
    }
    if (Object.keys(extra).length) facts.extra = extra;
    out.push(candidate(name, url, config.url, facts));
  }
  return out;
}
