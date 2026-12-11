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

/** One pipeline's leads: those it found, counted under every pipeline that found them. */
export const FoundByRowSchema = z.object({
  pipelineId: z.uuid(),
  name: z.string(),
  admitted: z.number().int(),
  ready: z.number().int(),
  contacted: z.number().int(),
  inTalks: z.number().int(),
  won: z.number().int(),
  toReady: MedianSchema,
  toClose: MedianSchema,
});
export type FoundByRow = z.infer<typeof FoundByRowSchema>;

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
});
export type ServiceRow = z.infer<typeof ServiceRowSchema>;

export const ServicesSectionSchema = z.object({
  rows: z.array(ServiceRowSchema),
  unlistedWon: z.number().int(),
});
export type ServicesSection = z.infer<typeof ServicesSectionSchema>;

export const InsightsSchema = z.object({
  foundBy: z.array(FoundByRowSchema),
  services: ServicesSectionSchema,
});
export type Insights = z.infer<typeof InsightsSchema>;
