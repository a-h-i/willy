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
