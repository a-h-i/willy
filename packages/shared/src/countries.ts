const ALIASES: Record<string, string> = {
  usa: "US",
  "united states of america": "US",
  uk: "GB",
  "great britain": "GB",
  "the netherlands": "NL",
  "czech republic": "CZ",
  turkey: "TR",
  "hong kong": "HK",
  myanmar: "MM",
  "ivory coast": "CI",
  "bosnia and herzegovina": "BA",
};

const NOT_COUNTRIES = new Set([
  "EU",
  "EZ",
  "UN",
  "ZZ",
  "XA",
  "XB",
  "AN",
  "BU",
  "CS",
  "DD",
  "DY",
  "FX",
  "HV",
  "NH",
  "RH",
  "SU",
  "TP",
  "UK",
  "VD",
  "YD",
  "YU",
  "ZR",
  "AC",
  "CP",
  "DG",
  "EA",
  "IC",
  "TA",
  "QO",
]);

const CODES = (() => {
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const names = new Intl.DisplayNames(["en"], { type: "region" });
  const byName = new Map<string, string>();
  const codes = new Set<string>();
  for (const a of letters) {
    for (const b of letters) {
      const code = `${a}${b}`;
      const name = names.of(code);
      if (!name || name === code || NOT_COUNTRIES.has(code)) continue;
      codes.add(code);
      byName.set(name.toLowerCase(), code);
    }
  }
  return { byName, codes };
})();

/** The ISO 3166-1 alpha-2 code of a code or an English country name, or undefined. */
export function countryCode(input: string): string | undefined {
  const text = input.trim();
  const lower = text.toLowerCase();
  const upper = text.toUpperCase();
  return ALIASES[lower] ?? (CODES.codes.has(upper) ? upper : CODES.byName.get(lower));
}
