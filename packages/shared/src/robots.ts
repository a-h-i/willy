import { z } from "zod";

/** How long a read robots.txt is used before it is revalidated. */
export const ROBOTS_REVALIDATE_MS = 24 * 60 * 60 * 1000;

/** How long a read robots.txt is kept since it was last fetched or revalidated. */
export const ROBOTS_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

/** How long an unavailable robots.txt (5xx, 429, timeout, DNS) stays cached, or delays the next revalidation. */
export const ROBOTS_UNAVAILABLE_TTL_MS = 5 * 60 * 1000;

const MAX_URL = 2048;

/** A site origin: scheme and host, with a port when not the default. */
export const RobotsOriginSchema = z
  .string()
  .max(MAX_URL)
  .refine((value) => {
    try {
      const url = new URL(value);
      return (url.protocol === "http:" || url.protocol === "https:") && url.origin === value;
    } catch {
      return false;
    }
  }, "must be an http(s) origin");

/** One Allow or Disallow line of the group that applies to willy. */
export const RobotsRuleSchema = z.object({
  allow: z.boolean(),
  path: z.string().min(1).max(MAX_URL),
});

/** robots.txt as the crawler reads it: its rules, or an allow-all or deny-all verdict. */
export const RobotsSchema = z.object({
  rules: z.union([
    z.array(RobotsRuleSchema).max(10_000),
    z.literal("allow-all"),
    z.literal("deny-all"),
  ]),
  sitemaps: z.array(z.string().max(MAX_URL)).max(1000),
  /** robots.txt could not be read (an error, 5xx or 429), so every path is denied. */
  unavailable: z.boolean().optional(),
  /** The robots.txt host name does not resolve. */
  unreachable: z.boolean().optional(),
});
export type RobotsResult = z.infer<typeof RobotsSchema>;

/** The validators robots.txt answered with, kept for a later conditional request. */
export const RobotsValidatorsSchema = z.object({
  etag: z.string().max(1024).optional(),
  lastModified: z.string().max(256).optional(),
});

export const RobotsLookupQuerySchema = z.object({ origin: RobotsOriginSchema });

/** A cached entry: used until `revalidateAt`, revalidated until `expiresAt`, then gone. */
export const RobotsEntrySchema = RobotsSchema.extend(RobotsValidatorsSchema.shape).extend({
  revalidateAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});
export type RobotsEntry = z.infer<typeof RobotsEntrySchema>;

/** The origin's unexpired entry, or null when there is none. */
export const RobotsLookupResponseSchema = z.object({ robots: RobotsEntrySchema.nullable() });
export type RobotsLookupResponse = z.infer<typeof RobotsLookupResponseSchema>;

/** What a fetch of robots.txt found: a new result, the cached one confirmed by a 304, or no answer. */
export const RobotsStoreRequestSchema = z.discriminatedUnion("outcome", [
  RobotsValidatorsSchema.extend({
    outcome: z.literal("read"),
    origin: RobotsOriginSchema,
    robots: RobotsSchema.extend({
      unavailable: z.literal(false).optional(),
      unreachable: z.literal(false).optional(),
    }),
  }),
  z.object({ outcome: z.literal("not_modified"), origin: RobotsOriginSchema }),
  z.object({
    outcome: z.literal("unavailable"),
    origin: RobotsOriginSchema,
    robots: RobotsSchema.extend({ unavailable: z.literal(true) }),
  }),
]);
export type RobotsStoreRequest = z.infer<typeof RobotsStoreRequestSchema>;
