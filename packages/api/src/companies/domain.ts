import { domainToASCII } from "node:url";
import { parse } from "tldts";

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
  const parsed = parse(input.trim(), { allowPrivateDomains: true });
  if (parsed.isIp || !parsed.domain) {
    return { reason: "no_domain" };
  }
  if (parsed.isPrivate || CODE_HOSTS.has(parsed.domain)) {
    return { reason: "no_company_domain" };
  }
  return { domain: domainToASCII(parsed.domain) || parsed.domain };
}
