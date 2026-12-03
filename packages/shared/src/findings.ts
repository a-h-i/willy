import { z } from "zod";
import { LeaderRoleSchema, PostPlatformSchema } from "./signals";

const int = () => z.number().int();

/** A schema.org Organization as a site's own JSON-LD states it, cut to these limits. */
export const OrgDataSchema = z.object({
  url: z.string(),
  numberOfEmployees: z
    .object({ value: int().optional(), min: int().optional(), max: int().optional() })
    .optional(),
  foundingDate: z.string().max(40).optional(),
  addressCountry: z.string().max(100).optional(),
  addressLocality: z.string().max(100).optional(),
  founders: z.array(z.string().max(120)).max(5),
  description: z.string().max(300).optional(),
  keywords: z.array(z.string().max(80)).max(10).optional(),
  knowsAbout: z.array(z.string().max(80)).max(10).optional(),
  naics: z.string().max(20).optional(),
  isicV4: z.string().max(20).optional(),
});
export type OrgData = z.infer<typeof OrgDataSchema>;

/** The home page's organization name, Open Graph site name, description, Open Graph description and keywords meta tags. */
export const SiteMetaSchema = z.object({
  orgName: z.string().max(200).optional(),
  siteName: z.string().max(200).optional(),
  description: z.string().max(300).optional(),
  ogDescription: z.string().max(300).optional(),
  keywords: z.array(z.string().max(80)).max(10),
});
export type SiteMeta = z.infer<typeof SiteMetaSchema>;

const FindingSourcesSchema = z
  .array(z.object({ url: z.url(), quote: z.string().min(10).max(300).optional() }))
  .min(1)
  .max(5);

const finding = <K extends string, V extends z.ZodType>(kind: K, value: V) =>
  z.object({
    kind: z.literal(kind),
    value,
    sources: FindingSourcesSchema,
    jobId: z.uuid().nullable(),
  });

/** One fact a flow node found about a company, with its sources. */
export const FindingSchema = z.discriminatedUnion("kind", [
  finding(
    "team_size",
    z.object({
      count: int().min(1),
      min: int().optional(),
      max: int().optional(),
      asOf: z.iso.date().optional(),
    }),
  ),
  finding(
    "headquarters",
    z.object({
      country: z.string().regex(/^[A-Z]{2}$/),
      city: z.string().max(100).optional(),
    }),
  ),
  finding("founded", z.object({ year: int().min(1800).max(2100) })),
  finding("leader", z.object({ name: z.string().min(1).max(120), role: LeaderRoleSchema })),
  finding("industry", z.object({ phrase: z.string().min(1).max(80) })),
]);
export type Finding = z.infer<typeof FindingSchema>;

/** What a facts node stores in `flow_results`: its findings and, for the site and Wikidata, the keywords they state. */
export const FactsNodeDataSchema = z.object({
  findings: z.array(FindingSchema).max(20),
  keywords: z.array(z.string().max(80)).max(30).default([]),
});
export type FactsNodeData = z.infer<typeof FactsNodeDataSchema>;

/** What the crawl stores as the `site` node: the findings of its organization data, its feed links and the site's name. */
export const SiteResultSchema = FactsNodeDataSchema.extend({
  feeds: z.array(z.string()).max(10).default([]),
  name: z.string().max(200).optional(),
});
export type SiteResult = z.infer<typeof SiteResultSchema>;

/** One post a posts node found: an item of a feed or a story, cut to these limits. */
export const PostItemSchema = z.object({
  url: z.url(),
  title: z.string().max(300),
  author: z.string().max(120).optional(),
  text: z.string().max(500),
  publishedAt: z.iso.datetime().optional(),
  platform: PostPlatformSchema,
  companyFeed: z.boolean().default(false),
});
export type PostItem = z.infer<typeof PostItemSchema>;

/** What a posts node stores in `flow_results`. */
export const PostsNodeDataSchema = z.object({ items: z.array(PostItemSchema).max(30) });
export type PostsNodeData = z.infer<typeof PostsNodeDataSchema>;

/** A page handed to a model, cited by its `ref`. */
export const ExtractDocumentSchema = z.object({
  ref: z.string().regex(/^d\d+$/),
  url: z.string(),
  text: z.string().max(4500),
});
export type ExtractDocument = z.infer<typeof ExtractDocumentSchema>;

/** The documents as tagged blocks separated by a blank line, `<` escaped so no text or URL closes its block. */
export function renderDocuments(documents: ExtractDocument[]): string {
  const escaped = (s: string) => s.replaceAll("<", "&lt;");
  return documents
    .map(
      (d) =>
        `<document ref="${d.ref}" url="${escaped(d.url).replaceAll('"', "&quot;")}">\n${escaped(d.text)}\n</document>`,
    )
    .join("\n\n");
}
