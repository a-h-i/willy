import type { Candidate, TenderRecord } from "@willy/shared";
import { isSharedHost, siteOf } from "@willy/shared/site";

/** One organisation named on a notice, in one role. */
export interface TenderParty {
  name: string;
  website: string | null;
  country?: string;
  record: TenderRecord;
}

export interface GroupedParties {
  candidates: Candidate[];
  skipped: { no_domain: number; shared_host: number };
}

const MAX_TENDERS = 20;

/** The website as an http(s) URL, `https://` added when it has no scheme; null for another scheme or an IP host. */
function websiteUrl(website: string): URL | null {
  const text = website.trim();
  const hasScheme = text.includes("://") || /^[a-z][a-z0-9+.-]*:(?!\d)/i.test(text);
  try {
    const url = new URL(hasScheme ? text : `https://${text}`);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return siteOf(url.hostname) ? url : null;
  } catch {
    return null;
  }
}

const newestFirst = (a: TenderParty, b: TenderParty) =>
  a.record.publishedAt < b.record.publishedAt
    ? 1
    : a.record.publishedAt > b.record.publishedAt
      ? -1
      : 0;

/** One candidate per registrable domain of the parties' websites, carrying their tenders newest first; parties without a usable website or on a shared host are counted. */
export function groupParties(
  parties: TenderParty[],
  log: (msg: string) => void = () => {},
): GroupedParties {
  const skipped = { no_domain: 0, shared_host: 0 };
  const bySite = new Map<string, { url: URL; party: TenderParty }[]>();
  for (const party of parties) {
    const url = party.website ? websiteUrl(party.website) : null;
    const site = url ? siteOf(url.hostname) : undefined;
    const notice = `${party.record.noticeId} ${party.record.role}`;
    if (!url || !site) {
      skipped.no_domain++;
      log(`tender party skipped, no domain: ${notice}`);
    } else if (isSharedHost(site)) {
      skipped.shared_host++;
      log(`tender party skipped, shared host ${site}: ${notice}`);
    } else {
      const group = bySite.get(site) ?? [];
      group.push({ url, party });
      bySite.set(site, group);
      log(`tender party kept as ${site}: ${notice}`);
    }
  }
  const candidates: Candidate[] = [];
  for (const [site, group] of bySite) {
    group.sort((a, b) => newestFirst(a.party, b.party));
    const [newest] = group;
    if (!newest) continue;
    const seen = new Set<string>();
    const tenders: TenderRecord[] = [];
    for (const { party } of group) {
      const { source, noticeId, role } = party.record;
      const key = `${source}|${noticeId}|${role}`;
      if (seen.has(key)) continue;
      seen.add(key);
      tenders.push(party.record);
    }
    const country = group.find((g) => g.party.country)?.party.country;
    candidates.push({
      name: newest.party.name.slice(0, 200),
      url: newest.url.href,
      domain: site,
      sourceUrl: newest.party.record.url,
      facts: country ? { country } : {},
      tenders: tenders.slice(0, MAX_TENDERS),
    });
  }
  return { candidates, skipped };
}
