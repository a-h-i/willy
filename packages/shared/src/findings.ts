import { z } from "zod";
import { PostPlatformSchema } from "./signals";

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

/** One post a feed or a story search found, cut to these limits. */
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
