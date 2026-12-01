import { z } from "zod";
import { CandidateFactsSchema } from "./companies";
import { CompanyFactsSchema } from "./facts";
import { PageKindSchema, SignalSchema } from "./signals";

export const QUALIFY_PROMPT_VERSION = "qualify-v1";

function fitOutput<C extends z.ZodType>(cites: (max: number) => C) {
  return z.object({
    rationale: z
      .array(z.object({ text: z.string().min(1).max(500), citations: cites(10) }))
      .min(1)
      .max(8),
    disqualifiers: z
      .array(z.object({ text: z.string().min(1).max(200), citations: cites(5) }))
      .max(5),
    score: z.number().int().min(0).max(100),
  });
}

/** Model output schema whose citations may only name the given dossier refs. */
export function fitOutputSchema(refs: string[]) {
  const [first, ...rest] = refs;
  return fitOutput((max) =>
    first === undefined ? z.array(z.never()).max(0) : z.array(z.enum([first, ...rest])).max(max),
  );
}

export const FitOutputSchema = fitOutput((max) => z.array(z.string().max(20)).max(max));
export type FitOutput = z.infer<typeof FitOutputSchema>;

export const DossierSignalSchema = SignalSchema.and(
  z.object({ ref: z.string().regex(/^s\d{1,3}$/), key: z.string(), firstSeenAt: z.iso.datetime() }),
);
export type DossierSignal = z.infer<typeof DossierSignalSchema>;

export const DossierPageSchema = z.object({
  ref: z.string().regex(/^p\d{1,2}$/),
  url: z.string(),
  kind: PageKindSchema,
  excerpt: z.string().max(1500),
  fetchedAt: z.iso.datetime(),
});
export type DossierPage = z.infer<typeof DossierPageSchema>;

export const DossierSchema = z.object({
  company: z.object({
    name: z.string(),
    domain: z.string(),
    facts: CompanyFactsSchema,
    sourceFacts: z.array(z.object({ source: z.string(), facts: CandidateFactsSchema })),
  }),
  signals: z.array(DossierSignalSchema).max(150),
  ruleMatches: z.array(
    z.object({
      label: z.string(),
      points: z.number().nullable(),
      signalRefs: z.array(z.string()),
    }),
  ),
  pages: z.array(DossierPageSchema).max(8),
});
export type Dossier = z.infer<typeof DossierSchema>;

export function dossierRefs(d: Dossier): string[] {
  return [...d.signals.map((s) => s.ref), ...d.pages.map((p) => p.ref)];
}
