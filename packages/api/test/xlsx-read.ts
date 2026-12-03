import { inflateRawSync } from "node:zlib";

interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching the control characters is the point
const FORBIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]|\uFFFE|\uFFFF/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9A-Fa-f]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (_m, ref: string) => {
    if (ref === "amp") return "&";
    if (ref === "lt") return "<";
    if (ref === "gt") return ">";
    if (ref === "quot") return '"';
    if (ref === "apos") return "'";
    const code =
      ref[1] === "x" ? Number.parseInt(ref.slice(2), 16) : Number.parseInt(ref.slice(1), 10);
    const text = String.fromCodePoint(code);
    if (FORBIDDEN.test(text) && code !== 0) throw new Error(`forbidden character reference ${ref}`);
    if (code === 0) throw new Error("forbidden character reference &#0;");
    return text;
  });
}

function checkText(text: string): void {
  if (FORBIDDEN.test(text)) throw new Error("XML contains a forbidden character");
  if (LONE_SURROGATE.test(text)) throw new Error("XML contains a lone surrogate");
  if (/&(?!(#x[0-9A-Fa-f]+|#[0-9]+|amp|lt|gt|quot|apos);)/.test(text))
    throw new Error("XML contains a bare ampersand");
  if (text.includes("<")) throw new Error("XML contains a bare <");
}

function parseAttrs(source: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const rest = source.replace(
    /([^\s=]+)\s*=\s*"([^"]*)"|([^\s=]+)\s*=\s*'([^']*)'/g,
    (_m, k1, v1, k2, v2) => {
      const key = (k1 ?? k2) as string;
      const value = (v1 ?? v2) as string;
      checkText(value);
      if (key in attrs) throw new Error(`duplicate attribute ${key}`);
      attrs[key] = decodeEntities(value);
      return "";
    },
  );
  if (rest.trim() !== "") throw new Error(`bad attributes: ${rest.trim()}`);
  return attrs;
}

export function parseXml(xml: string): XmlNode {
  const root: XmlNode = { name: "#root", attrs: {}, children: [], text: "" };
  const stack: XmlNode[] = [root];
  const token =
    /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<(\/?)([^\s/>]+)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>|([^<]+)|(<)/g;
  for (const m of xml.matchAll(token)) {
    if (m[6] !== undefined) throw new Error("stray <");
    if (m[5] !== undefined) {
      checkText(m[5]);
      const top = stack[stack.length - 1] as XmlNode;
      if (stack.length === 1 && m[5].trim() !== "")
        throw new Error("text outside the root element");
      top.text += decodeEntities(m[5]);
      continue;
    }
    if (m[2] === undefined) continue;
    const name = m[2];
    if (m[1] === "/") {
      const open = stack.pop() as XmlNode;
      if (stack.length === 0 || open.name !== name)
        throw new Error(`mismatched closing tag ${name}`);
      continue;
    }
    const node: XmlNode = { name, attrs: parseAttrs(m[3] ?? ""), children: [], text: "" };
    (stack[stack.length - 1] as XmlNode).children.push(node);
    if (m[4] !== "/") stack.push(node);
  }
  if (stack.length !== 1) throw new Error("unclosed element");
  if (root.children.length !== 1) throw new Error("expected exactly one root element");
  return root.children[0] as XmlNode;
}

function find(node: XmlNode, name: string): XmlNode[] {
  return node.children.filter((c) => c.name === name);
}

function textOf(node: XmlNode): string {
  if (node.name === "t") return node.text;
  return node.children
    .filter((c) => c.name === "t" || c.name === "r")
    .map((c) => (c.name === "r" ? find(c, "t").map(textOf).join("") : c.text))
    .join("");
}

function unzip(bytes: Uint8Array): Map<string, Buffer> {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("not a zip: no end of central directory");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = new Map<string, Buffer>();
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("bad central directory entry");
    const method = buf.readUInt16LE(p + 10);
    const compressedSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (buf.readUInt32LE(localOffset) !== 0x04034b50) throw new Error("bad local header");
    const dataStart =
      localOffset + 30 + buf.readUInt16LE(localOffset + 26) + buf.readUInt16LE(localOffset + 28);
    const raw = buf.subarray(dataStart, dataStart + compressedSize);
    if (method === 0) files.set(name, Buffer.from(raw));
    else if (method === 8) files.set(name, inflateRawSync(raw));
    else throw new Error(`unsupported zip method ${method}`);
  }
  return files;
}

function columnIndex(ref: string): number {
  const letters = /^[A-Z]+/.exec(ref)?.[0];
  if (!letters) throw new Error(`bad cell reference ${ref}`);
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function rowIndex(ref: string): number {
  const digits = /\d+$/.exec(ref)?.[0];
  if (!digits) throw new Error(`bad cell reference ${ref}`);
  return Number.parseInt(digits, 10) - 1;
}

function entry(files: Map<string, Buffer>, name: string): string | undefined {
  return files.get(name)?.toString("utf8");
}

function readCell(cell: XmlNode, shared: string[]): string {
  const type = cell.attrs.t;
  if (type === "inlineStr") return find(cell, "is").map(textOf).join("");
  const v = find(cell, "v")[0]?.text ?? "";
  if (type === "s") {
    const s = shared[Number.parseInt(v, 10)];
    if (s === undefined) throw new Error(`shared string ${v} missing`);
    return s;
  }
  if (type === "b") return v === "1" ? "true" : "false";
  return v;
}

export function readWorkbook(bytes: Uint8Array): Map<string, string[][]> {
  const files = unzip(bytes);
  const workbookXml = entry(files, "xl/workbook.xml");
  const relsXml = entry(files, "xl/_rels/workbook.xml.rels");
  if (workbookXml === undefined || relsXml === undefined) throw new Error("workbook parts missing");
  const workbook = parseXml(workbookXml);
  const rels = new Map<string, string>();
  for (const r of find(parseXml(relsXml), "Relationship"))
    rels.set(r.attrs.Id as string, r.attrs.Target as string);
  const sharedXml = entry(files, "xl/sharedStrings.xml");
  const shared = sharedXml === undefined ? [] : find(parseXml(sharedXml), "si").map(textOf);

  const sheets = new Map<string, string[][]>();
  for (const sheet of find(find(workbook, "sheets")[0] as XmlNode, "sheet")) {
    const relId = sheet.attrs["r:id"] as string;
    const target = rels.get(relId);
    if (target === undefined) throw new Error(`relationship ${relId} missing`);
    const path = target.startsWith("/") ? target.slice(1) : `xl/${target}`;
    const sheetXml = entry(files, path);
    if (sheetXml === undefined) throw new Error(`sheet part ${path} missing`);
    const data = find(parseXml(sheetXml), "sheetData")[0];
    const rows: string[][] = [];
    for (const row of data ? find(data, "row") : []) {
      for (const cell of find(row, "c")) {
        const ref = cell.attrs.r as string;
        const r = rowIndex(ref);
        const c = columnIndex(ref);
        while (rows.length <= r) rows.push([]);
        const out = rows[r] as string[];
        while (out.length <= c) out.push("");
        out[c] = readCell(cell, shared);
      }
    }
    const width = Math.max(0, ...rows.map((r) => r.length));
    for (const r of rows) while (r.length < width) r.push("");
    sheets.set(sheet.attrs.name as string, rows);
  }
  return sheets;
}
