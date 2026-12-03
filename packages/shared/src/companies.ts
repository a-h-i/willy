import { z } from "zod";
import { TenderRecordSchema } from "./tenders";

export const CandidateFactsSchema = z.strictObject({
  teamSize: z.number().int().optional(),
  regions: z.array(z.string()).optional(),
  country: z.string().optional(),
  postedAt: z.iso.datetime().optional(),
  batch: z.string().optional(),
  status: z.string().optional(),
  isHiring: z.boolean().optional(),
  tags: z.array(z.string()).optional(),
  extra: z.record(z.string(), z.string()).optional(),
});
export type CandidateFacts = z.infer<typeof CandidateFactsSchema>;

export const CandidateSchema = z.object({
  name: z.string().max(200),
  url: z.string().nullable(),
  domain: z.string().nullable(),
  sourceUrl: z.string(),
  facts: CandidateFactsSchema,
  tenders: z.array(TenderRecordSchema).max(20).default([]),
});
export type Candidate = z.infer<typeof CandidateSchema>;
