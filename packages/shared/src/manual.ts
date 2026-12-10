import { z } from "zod";
import { NewEntitySchema } from "./engine/findings";
import { type DomainRejection, registrableDomain } from "./site";

const REJECTION_MESSAGES: Record<DomainRejection, string> = {
  no_domain: "Enter a domain, such as example.com.",
  no_company_domain: "That site hosts many companies' pages; enter the company's own domain.",
};

/** A typed domain or URL, as the registrable domain intake would give it. */
export const ManualDomainSchema = z
  .string()
  .trim()
  .transform((input, ctx) => {
    const result = registrableDomain(input);
    if ("domain" in result) return result.domain;
    ctx.addIssue({ code: "custom", message: REJECTION_MESSAGES[result.reason] });
    return z.NEVER;
  });

export const AddManualCompanySchema = z.object({ domain: ManualDomainSchema });
export type AddManualCompany = z.infer<typeof AddManualCompanySchema>;

export const MAX_MANUAL_BATCH = 500;
export const MAX_MANUAL_ENTRY = 2048;

/** A batch of typed domains or URLs to add at once, as entered. */
export const AddManualBatchSchema = z.object({
  entries: z
    .array(
      z.string().max(MAX_MANUAL_ENTRY, `Each entry is at most ${MAX_MANUAL_ENTRY} characters.`),
    )
    .min(1, "Enter at least one domain.")
    .check((ctx) => {
      if (ctx.value.length <= MAX_MANUAL_BATCH) return;
      ctx.issues.push({
        code: "custom",
        input: ctx.value,
        message: `At most ${MAX_MANUAL_BATCH} domains at once; this list has ${ctx.value.length}.`,
      });
    }),
});
export type AddManualBatch = z.infer<typeof AddManualBatchSchema>;

/** What a click on the Manual pipeline carries: the companies to add, by registrable domain, with their names. */
export const ManualRunInputSchema = z.object({
  rows: z
    .array(NewEntitySchema.pick({ domain: true, name: true }))
    .min(1)
    .max(MAX_MANUAL_BATCH),
});
export type ManualRunInput = z.infer<typeof ManualRunInputSchema>;

export type ManualEntryCheck = { input: string; domain: string } | { input: string; error: string };

/** The pasted text's entries, split on line breaks, commas, semicolons and whitespace. */
export function splitManualEntries(text: string): string[] {
  return text.split(/[\s,;]+/).filter((entry) => entry !== "");
}

/** The rows of CSV text, split on its delimiter (a comma, or a semicolon when the first line has more of those), with quoted cells unquoted. */
function csvRows(text: string): string[][] {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
  const delimiter =
    (firstLine.match(/;/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? ";" : ",";
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === delimiter) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell !== "" || row.length > 0) rows.push([...row, cell]);
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

const looksLikeDomain = (cell: string) => {
  const result = registrableDomain(cell.trim());
  return "domain" in result || result.reason === "no_company_domain";
};

/** A CSV file's entries: the column with the most domains or URLs below its first row (the first on a tie), else the first column. */
export function csvManualEntries(text: string): string[] {
  const rows = csvRows(text);
  const width = Math.max(0, ...rows.map((r) => r.length));
  const counts = Array.from(
    { length: width },
    (_, i) => rows.slice(1).filter((r) => looksLikeDomain(r[i] ?? "")).length,
  );
  const most = Math.max(0, ...counts);
  const column = most > 0 ? counts.indexOf(most) : undefined;
  const cells = rows.map((r) => (r[column ?? 0] ?? "").trim());
  const body = column !== undefined && !looksLikeDomain(cells[0] ?? "") ? cells.slice(1) : cells;
  return body.filter((cell) => cell !== "");
}

/** Each entry normalised like a single add, or why it names no company; duplicates of a domain or of an invalid entry collapse to the first. */
export function checkManualEntries(entries: string[]): {
  entries: ManualEntryCheck[];
  duplicates: number;
} {
  const seen = new Set<string>();
  const checked: ManualEntryCheck[] = [];
  for (const raw of entries) {
    const input = raw.trim();
    const parsed = ManualDomainSchema.safeParse(input);
    const key = parsed.success ? parsed.data : `invalid:${input}`;
    if (seen.has(key)) continue;
    seen.add(key);
    checked.push(
      parsed.success
        ? { input, domain: parsed.data }
        : { input, error: parsed.error.issues[0]?.message ?? REJECTION_MESSAGES.no_domain },
    );
  }
  return { entries: checked, duplicates: entries.length - checked.length };
}
