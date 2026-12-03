import { z } from "zod";
import type { Signal, SignalStrength } from "./signals";

const cpv8 = z.string().regex(/^\d{8}$/, "CPV codes are 8 digits.");

export const TenderSourceSchema = z.enum(["ted", "uk_fts", "uk_cf"]);
export type TenderSource = z.infer<typeof TenderSourceSchema>;

export const TenderRoleSchema = z.enum(["buyer", "winner"]);
export type TenderRole = z.infer<typeof TenderRoleSchema>;

export const TenderRecordSchema = z.object({
  source: TenderSourceSchema,
  noticeId: z.string().max(100),
  role: TenderRoleSchema,
  title: z.string().max(500),
  buyer: z.string().max(300),
  url: z.url(),
  publishedAt: z.iso.datetime(),
  valueAmount: z.number().nonnegative().optional(),
  currency: z.string().length(3).optional(),
  deadline: z.iso.datetime().optional(),
  cpv: z.array(cpv8).max(10),
  activity: z.string().max(40).optional(),
  matchedBy: z.enum(["code", "keyword"]),
  noticeType: z.enum(["tender", "award"]),
});
export type TenderRecord = z.infer<typeof TenderRecordSchema>;

const keywordList = z
  .array(
    z
      .string()
      .trim()
      .min(2, "Keywords are 2 to 60 characters.")
      .max(60, "Keywords are 2 to 60 characters."),
  )
  .max(50, "At most 50 keywords per language.");

export const TenderSelectionSchema = z.object({
  roles: z.array(TenderRoleSchema).min(1, "Pick at least one role."),
  cpv: z.array(cpv8).max(50, "At most 50 CPV codes."),
  keywords: z.partialRecord(z.enum(["en", "ro", "el"]), keywordList),
});
export type TenderSelection = z.infer<typeof TenderSelectionSchema>;

export const TENDER_SELECTION_DEFAULT: TenderSelection = {
  roles: ["buyer", "winner"],
  cpv: [
    "72310000",
    "72400000",
    "72415000",
    "72416000",
    "72500000",
    "72600000",
    "72700000",
    "72800000",
    "72810000",
    "72150000",
    "72222000",
    "72267000",
    "48800000",
  ],
  keywords: {
    en: [
      "cloud",
      "hosting",
      "migration",
      "data residency",
      "data sovereignty",
      "sovereign cloud",
      "Kubernetes",
      "DevOps",
      "SRE",
      "disaster recovery",
      "penetration test",
      "ISO 27001",
      "NIS2",
      "open source",
      "self-hosted",
    ],
    ro: ["servicii cloud", "găzduire", "migrare", "centru de date"],
    el: ["υπηρεσίες νέφους", "φιλοξενία", "μετάπτωση", "κέντρο δεδομένων"],
  },
};

/** CPV divisions in which a keyword match counts. */
export const IT_ADJACENT_DIVISIONS = ["30", "48", "50", "64", "72", "79"] as const;

/** Lower-cased text in NFD with its combining marks stripped. */
export function foldText(text: string): string {
  return text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** How a notice passes the selection: a selected CPV code, a keyword with an IT-adjacent CPV division, or null. */
export function matchNotice(
  notice: { cpv: string[]; text: string },
  sel: Pick<TenderSelection, "cpv" | "keywords">,
): "code" | "keyword" | null {
  const prefixes = sel.cpv.map((code) => code.replace(/0+$/, ""));
  if (notice.cpv.some((code) => prefixes.some((p) => code.startsWith(p)))) return "code";
  const divisions: readonly string[] = IT_ADJACENT_DIVISIONS;
  if (!notice.cpv.some((code) => divisions.includes(code.slice(0, 2)))) return null;
  const text = foldText(notice.text);
  const keywords = Object.values(sel.keywords).flatMap((list) => list ?? []);
  // A keyword matches at the start of a word, so inflected forms still match.
  const hit = keywords.some((k) =>
    new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(foldText(k.trim()))}`, "u").test(text),
  );
  return hit ? "keyword" : null;
}

export type TenderSignal = Extract<Signal, { type: "tender" }>;

function strengthOf(record: TenderRecord): SignalStrength {
  if (record.role === "buyer" && record.noticeType === "tender") return "strong";
  if (record.role === "winner" && record.noticeType === "award") return "medium";
  return "weak";
}

/** The tender signal a record becomes. */
export function tenderSignal(record: TenderRecord): TenderSignal {
  const { url, publishedAt, ...value } = record;
  return {
    type: "tender",
    step: "tenders",
    url,
    observedAt: publishedAt,
    strength: strengthOf(record),
    evidence: record.title.slice(0, 500),
    value,
  };
}
