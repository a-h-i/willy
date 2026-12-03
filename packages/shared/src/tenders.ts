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

/** English labels of the buyer activity codes TED gives in `main-activity`: BT-10, and the BT-610 utilities codes it merges in. */
export const BT10_LABELS: Readonly<Record<string, string>> = {
  defence: "Defence",
  "econ-aff": "Economic affairs",
  education: "Education",
  "env-pro": "Environmental protection",
  "gen-pub": "General public services",
  "hc-am": "Housing and community amenities",
  health: "Health",
  "pub-os": "Public order and safety",
  rcr: "Recreation, culture and religion",
  "soc-pro": "Social protection",
  airport: "Airport-related activities",
  electricity: "Electricity",
  "gas-heat": "Production, transport or distribution of gas or heat",
  "gas-oil": "Extraction of gas or oil",
  port: "Port-related activities",
  post: "Postal services",
  rail: "Railway services",
  "solid-fuel": "Exploration or extraction of coal or other solid fuels",
  urttb: "Urban railway, tramway, trolleybus or bus services",
  water: "Water",
};

/** English CPV 2008 labels of the IT-adjacent divisions, at division, group and the selected classes' level. */
export const CPV_LABELS: Readonly<Record<string, string>> = {
  "30000000":
    "Office and computing machinery, equipment and supplies except furniture and software packages",
  "30100000": "Office machines, equipment and supplies except computers, printers and furniture",
  "30200000": "Computer equipment and supplies",
  "30210000": "Data-processing machines (hardware)",
  "30230000": "Computer-related equipment",
  "48000000": "Software package and information systems",
  "48100000": "Industry specific software package",
  "48200000": "Networking, Internet and intranet software package",
  "48300000": "Document creation, drawing, imaging, scheduling and productivity software package",
  "48400000": "Business transaction and personal business software package",
  "48500000": "Communication and multimedia software package",
  "48600000": "Database and operating software package",
  "48700000": "Software package utilities",
  "48800000": "Information systems and servers",
  "48810000": "Information systems",
  "48820000": "Servers",
  "48900000": "Miscellaneous software package and computer systems",
  "50000000": "Repair and maintenance services",
  "50100000": "Repair, maintenance and associated services of vehicles and related equipment",
  "50200000":
    "Repair, maintenance and associated services related to aircraft, railways, roads and marine equipment",
  "50300000":
    "Repair, maintenance and associated services related to personal computers, office equipment, telecommunications and audio-visual equipment",
  "50310000": "Maintenance and repair of office machinery",
  "50320000": "Repair and maintenance services of personal computers",
  "50330000": "Maintenance services of telecommunications equipment",
  "50340000": "Repair and maintenance services of audio-visual and optical equipment",
  "50400000": "Repair and maintenance services of medical and precision equipment",
  "50500000":
    "Repair and maintenance services for pumps, valves, taps and metal containers and machinery",
  "50600000": "Repair and maintenance services of security and defence materials",
  "50700000": "Repair and maintenance services of building installations",
  "50800000": "Miscellaneous repair and maintenance services",
  "64000000": "Postal and telecommunications services",
  "64100000": "Post and courier services",
  "64200000": "Telecommunications services",
  "64210000": "Telephone and data transmission services",
  "64220000": "Telecommunication services except telephone and data transmission services",
  "72000000": "IT services: consulting, software development, Internet and support",
  "72100000": "Hardware consultancy services",
  "72150000": "Computer audit consultancy and hardware consultancy services",
  "72200000": "Software programming and consultancy services",
  "72210000": "Programming services of packaged software products",
  "72220000": "Systems and technical consultancy services",
  "72222000": "Information systems or technology strategic review and planning services",
  "72230000": "Custom software development services",
  "72240000": "Systems analysis and programming services",
  "72250000": "System and support services",
  "72260000": "Software-related services",
  "72267000": "Software maintenance and repair services",
  "72300000": "Data services",
  "72310000": "Data-processing services",
  "72320000": "Database services",
  "72400000": "Internet services",
  "72410000": "Provider services",
  "72415000": "World wide web (www) site operation host services",
  "72416000": "Application service providers",
  "72500000": "Computer-related services",
  "72600000": "Computer support and consultancy services",
  "72700000": "Computer network services",
  "72800000": "Computer audit and testing services",
  "72810000": "Computer audit services",
  "72820000": "Computer testing services",
  "72900000": "Computer back-up and catalogue conversion services",
  "79000000": "Business services: law, marketing, consulting, recruitment, printing and security",
  "79100000": "Legal services",
  "79200000": "Accounting, auditing and fiscal services",
  "79300000": "Market and economic research; polling and statistics",
  "79400000": "Business and management consultancy and related services",
  "79500000": "Office-support services",
  "79600000": "Recruitment services",
  "79700000": "Investigation and security services",
  "79800000": "Printing and related services",
  "79900000": "Miscellaneous business and business-related services",
};

/** The label of the code's longest prefix that `CPV_LABELS` holds, or undefined outside its divisions. */
export function cpvLabel(code: string): string | undefined {
  for (let digits = 8; digits >= 2; digits--) {
    const label = CPV_LABELS[code.slice(0, digits).padEnd(8, "0")];
    if (label) return label;
  }
  return undefined;
}
