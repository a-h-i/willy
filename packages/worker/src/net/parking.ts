/** Parking and domain-sale services; a host matches the site or any subdomain of it. */
const PARKING_SITES = [
  "sedo.com",
  "dan.com",
  "afternic.com",
  "hugedomains.com",
  "parkingcrew.net",
  "bodis.com",
  "above.com",
];

/** Sites that are parking only under their domain-sale paths. */
const SALE_PATHS: Record<string, RegExp> = {
  "godaddy.com": /^\/([a-z]{2}-[a-z]{2}\/)?(forsale|domainsearch)(\/|$)/i,
};

const under = (host: string, site: string) => host === site || host.endsWith(`.${site}`);

/** Whether the URL is a parking or domain-sale page, which stands for a dead domain. */
export function isParkingUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (PARKING_SITES.some((site) => under(host, site))) return true;
  return Object.entries(SALE_PATHS).some(
    ([site, paths]) => under(host, site) && paths.test(parsed.pathname),
  );
}
