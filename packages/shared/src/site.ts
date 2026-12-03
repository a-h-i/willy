import { parse } from "tldts";

const asciiHost = (domain: string) => {
  try {
    return new URL(`http://${domain}`).hostname;
  } catch {
    return domain;
  }
};

/** The registrable domain of a host or URL (private suffixes such as github.io count as public), and whether it sits under a private suffix. */
export function siteInfo(input: string): { site: string; isPrivate: boolean } | undefined {
  const parsed = parse(input.trim(), { allowPrivateDomains: true });
  if (parsed.isIp || !parsed.domain) return undefined;
  return {
    site: asciiHost(parsed.domain),
    isPrivate: parsed.isPrivate ?? false,
  };
}

/** The registrable domain of a host or URL, or undefined for an IP or a host without one. */
export const siteOf = (input: string): string | undefined => siteInfo(input)?.site;

/** Sites that host many companies' pages: code hosts, platforms, social, docs, app stores and job boards. */
const NON_COMPANY_SITES = new Set([
  "github.com",
  "gitlab.com",
  "bitbucket.org",
  "codeberg.org",
  "sourceforge.net",
  "huggingface.co",
  "npmjs.com",
  "pypi.org",
  "substack.com",
  "medium.com",
  "notion.site",
  "notion.so",
  "linktr.ee",
  "beehiiv.com",
  "ghost.io",
  "wordpress.com",
  "blogspot.com",
  "tumblr.com",
  "hashnode.dev",
  "dev.to",
  "wixsite.com",
  "webflow.io",
  "framer.website",
  "framer.ai",
  "carrd.co",
  "gitbook.io",
  "readthedocs.io",
  "typeform.com",
  "google.com",
  "apple.com",
  "microsoft.com",
  "youtube.com",
  "youtu.be",
  "linkedin.com",
  "x.com",
  "twitter.com",
  "facebook.com",
  "instagram.com",
  "tiktok.com",
  "reddit.com",
  "discord.gg",
  "discord.com",
  "t.me",
  "producthunt.com",
  "ycombinator.com",
  "wellfound.com",
  "angel.co",
  "greenhouse.io",
  "lever.co",
  "ashbyhq.com",
  "workable.com",
  "recruitee.com",
  "teamtailor.com",
  "personio.de",
  "personio.com",
  "smartrecruiters.com",
  "bamboohr.com",
  "breezy.hr",
  "jobvite.com",
  "myworkdayjobs.com",
  "workatastartup.com",
]);

/** Whether a host or URL sits under a private suffix or on a site that never identifies one company. */
export function isNonCompanySite(input: string): boolean {
  const info = siteInfo(input);
  return info !== undefined && (info.isPrivate || NON_COMPANY_SITES.has(info.site));
}

/** Registrable domains many public bodies share, so a website there never identifies one party. */
export const SHARED_HOSTS: ReadonlySet<string> = new Set([
  "gov.ro",
  "www.gov.uk",
  "www.gov.ie",
  "scot.nhs.uk",
  "nhs.wales",
  "europa.eu",
  "multiquote.com",
  "e-licitatie.ro",
  "etenders.gov.ie",
  "promitheus.gov.gr",
  "icb.nhs.uk",
  "gov.wales",
  "site.com",
  "force.com",
  "listafirme.ro",
  "forfuture.ro",
]);

/** Whether a registrable domain is one many public bodies share. */
export const isSharedHost = (site: string): boolean => SHARED_HOSTS.has(site);

export type DomainRejection = "no_domain" | "no_company_domain";

/** The registrable domain of a host or URL, or why it names no company. */
export function registrableDomain(input: string): { domain: string } | { reason: DomainRejection } {
  const info = siteInfo(input);
  if (!info) {
    return { reason: "no_domain" };
  }
  if (isNonCompanySite(info.site)) {
    return { reason: "no_company_domain" };
  }
  return { domain: info.site };
}
