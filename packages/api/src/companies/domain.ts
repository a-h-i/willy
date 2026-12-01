import { isNonCompanySite, siteInfo } from "@willy/shared/site";

export type DomainRejection = "no_domain" | "no_company_domain";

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
