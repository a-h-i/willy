import { siteInfo } from "@willy/shared/site";

const CODE_HOSTS = new Set([
  "github.com",
  "gitlab.com",
  "bitbucket.org",
  "codeberg.org",
  "huggingface.co",
  "npmjs.com",
  "pypi.org",
]);

export type DomainRejection = "no_domain" | "no_company_domain";

export function registrableDomain(input: string): { domain: string } | { reason: DomainRejection } {
  const info = siteInfo(input);
  if (!info) {
    return { reason: "no_domain" };
  }
  if (info.isPrivate || CODE_HOSTS.has(info.site)) {
    return { reason: "no_company_domain" };
  }
  return { domain: info.site };
}
