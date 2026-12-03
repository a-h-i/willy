import { z } from "zod";
import { ServiceSlugSchema } from "./services";

export const InsightsPeriodSchema = z.enum(["30d", "90d", "12m", "all"]);
export type InsightsPeriod = z.infer<typeof InsightsPeriodSchema>;

export const DEFAULT_INSIGHTS_PERIOD: InsightsPeriod = "90d";

/** The base under which a row, rate or median is too few to tell. */
export const MIN_SAMPLE = 10;

/** A median in days, `null` when taken over no leads, with the number of leads it was taken over. */
export const MedianSchema = z.object({ days: z.number().nullable(), of: z.number().int() });
export type Median = z.infer<typeof MedianSchema>;

export const SourceRowSchema = z.object({
  sourceId: z.uuid(),
  name: z.string(),
  admitted: z.number().int(),
  ready: z.number().int(),
  contacted: z.number().int(),
  inTalks: z.number().int(),
  won: z.number().int(),
  toReady: MedianSchema,
  toClose: MedianSchema,
});
export type SourceRow = z.infer<typeof SourceRowSchema>;

export const FitBandSchema = z.enum(["under_60", "60_79", "80_plus"]);
export type FitBand = z.infer<typeof FitBandSchema>;

/** Pitched leads whose fit for the service at their latest contact scored in `band`, and those of them won with the service. */
export const FitBandRowSchema = z.object({
  band: FitBandSchema,
  contacted: z.number().int(),
  won: z.number().int(),
});
export type FitBandRow = z.infer<typeof FitBandRowSchema>;

export const ServiceRowSchema = z.object({
  serviceId: z.uuid(),
  slug: ServiceSlugSchema,
  name: z.string(),
  ready: z.number().int(),
  contacted: z.number().int(),
  replied: z.number().int(),
  talking: z.number().int(),
  won: z.number().int(),
  wonPitched: z.number().int(),
  lost: z.number().int(),
  toClose: MedianSchema,
  fitBands: z.array(FitBandRowSchema),
});
export type ServiceRow = z.infer<typeof ServiceRowSchema>;

export const ServicesSectionSchema = z.object({
  rows: z.array(ServiceRowSchema),
  unlistedWon: z.number().int(),
});
export type ServicesSection = z.infer<typeof ServicesSectionSchema>;

export const InsightsSchema = z.object({
  sources: z.array(SourceRowSchema),
  services: ServicesSectionSchema,
});
export type Insights = z.infer<typeof InsightsSchema>;

/** The fewest base leads with a feature for Signals to show its row. */
export const FEATURE_MIN_LEADS = 3;

export const SignalRowSchema = z.object({
  feature: z.string(),
  leads: z.number().int(),
  replied: z.number().int(),
  won: z.number().int(),
  leadsWithout: z.number().int(),
  repliedWithout: z.number().int(),
  wonWithout: z.number().int(),
  replyDeltaPts: z.number().nullable(),
  winDeltaPts: z.number().nullable(),
});
export type SignalRow = z.infer<typeof SignalRowSchema>;

export const SignalsSectionSchema = z.object({
  rows: z.array(SignalRowSchema),
  base: z.number().int(),
  withoutEvidence: z.number().int(),
});
export type SignalsSection = z.infer<typeof SignalsSectionSchema>;
