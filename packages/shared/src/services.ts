import { z } from "zod";

export const ServiceSchema = z.object({
  slug: z.string().regex(/^[a-z0-9-]{2,60}$/),
  name: z.string().trim().min(1).max(120),
  pitch: z.string().max(4000),
  priceNotes: z.string().max(2000),
  targetSignals: z.array(z.string()).max(50),
  disqualifiers: z.array(z.string()).max(50),
  priorityWeight: z.number().min(0).max(1),
  active: z.boolean(),
});
export type Service = z.infer<typeof ServiceSchema>;

export const ServicesBundleSchema = z
  .object({
    kind: z.literal("willy.services"),
    version: z.literal(1),
    exportedAt: z.iso.datetime({ offset: true }),
    services: z.array(ServiceSchema),
  })
  .refine((b) => new Set(b.services.map((s) => s.slug)).size === b.services.length, {
    message: "duplicate service slug",
    path: ["services"],
  });
export type ServicesBundle = z.infer<typeof ServicesBundleSchema>;
