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

/** Every country code `countryCode` accepts. */
export const COUNTRY_CODES: readonly string[] = [...CODES.codes].sort();

/** The ISO 3166-1 alpha-2 code of a code or an English country name, or undefined. */
export function countryCode(input: string): string | undefined {
  const text = input.trim();
  const lower = text.toLowerCase();
  const upper = text.toUpperCase();
  return ALIASES[lower] ?? (CODES.codes.has(upper) ? upper : CODES.byName.get(lower));
}

/** ISO 3166-1 alpha-3 codes with their alpha-2 codes, as "ABC:AB" pairs. */
const ALPHA3_PAIRS =
  "AFG:AF ALA:AX ALB:AL DZA:DZ ASM:AS AND:AD AGO:AO AIA:AI ATA:AQ ATG:AG ARG:AR ARM:AM ABW:AW " +
  "AUS:AU AUT:AT AZE:AZ BHS:BS BHR:BH BGD:BD BRB:BB BLR:BY BEL:BE BLZ:BZ BEN:BJ BMU:BM BTN:BT " +
  "BOL:BO BES:BQ BIH:BA BWA:BW BVT:BV BRA:BR IOT:IO BRN:BN BGR:BG BFA:BF BDI:BI CPV:CV KHM:KH " +
  "CMR:CM CAN:CA CYM:KY CAF:CF TCD:TD CHL:CL CHN:CN CXR:CX CCK:CC COL:CO COM:KM COG:CG COD:CD " +
  "COK:CK CRI:CR CIV:CI HRV:HR CUB:CU CUW:CW CYP:CY CZE:CZ DNK:DK DJI:DJ DMA:DM DOM:DO ECU:EC " +
  "EGY:EG SLV:SV GNQ:GQ ERI:ER EST:EE SWZ:SZ ETH:ET FLK:FK FRO:FO FJI:FJ FIN:FI FRA:FR GUF:GF " +
  "PYF:PF ATF:TF GAB:GA GMB:GM GEO:GE DEU:DE GHA:GH GIB:GI GRC:GR GRL:GL GRD:GD GLP:GP GUM:GU " +
  "GTM:GT GGY:GG GIN:GN GNB:GW GUY:GY HTI:HT HMD:HM VAT:VA HND:HN HKG:HK HUN:HU ISL:IS IND:IN " +
  "IDN:ID IRN:IR IRQ:IQ IRL:IE IMN:IM ISR:IL ITA:IT JAM:JM JPN:JP JEY:JE JOR:JO KAZ:KZ KEN:KE " +
  "KIR:KI PRK:KP KOR:KR KWT:KW KGZ:KG LAO:LA LVA:LV LBN:LB LSO:LS LBR:LR LBY:LY LIE:LI LTU:LT " +
  "LUX:LU MAC:MO MDG:MG MWI:MW MYS:MY MDV:MV MLI:ML MLT:MT MHL:MH MTQ:MQ MRT:MR MUS:MU MYT:YT " +
  "MEX:MX FSM:FM MDA:MD MCO:MC MNG:MN MNE:ME MSR:MS MAR:MA MOZ:MZ MMR:MM NAM:NA NRU:NR NPL:NP " +
  "NLD:NL NCL:NC NZL:NZ NIC:NI NER:NE NGA:NG NIU:NU NFK:NF MKD:MK MNP:MP NOR:NO OMN:OM PAK:PK " +
  "PLW:PW PSE:PS PAN:PA PNG:PG PRY:PY PER:PE PHL:PH PCN:PN POL:PL PRT:PT PRI:PR QAT:QA REU:RE " +
  "ROU:RO RUS:RU RWA:RW BLM:BL SHN:SH KNA:KN LCA:LC MAF:MF SPM:PM VCT:VC WSM:WS SMR:SM STP:ST " +
  "SAU:SA SEN:SN SRB:RS SYC:SC SLE:SL SGP:SG SXM:SX SVK:SK SVN:SI SLB:SB SOM:SO ZAF:ZA SGS:GS " +
  "SSD:SS ESP:ES LKA:LK SDN:SD SUR:SR SJM:SJ SWE:SE CHE:CH SYR:SY TWN:TW TJK:TJ TZA:TZ THA:TH " +
  "TLS:TL TGO:TG TKL:TK TON:TO TTO:TT TUN:TN TUR:TR TKM:TM TCA:TC TUV:TV UGA:UG UKR:UA ARE:AE " +
  "GBR:GB USA:US UMI:UM URY:UY UZB:UZ VUT:VU VEN:VE VNM:VN VGB:VG VIR:VI WLF:WF ESH:EH YEM:YE " +
  "ZMB:ZM ZWE:ZW XKX:XK";

const ALPHA2_OF_ALPHA3 = new Map(
  ALPHA3_PAIRS.split(" ").map((pair) => pair.split(":") as [string, string]),
);
const ALPHA3_OF_ALPHA2 = new Map([...ALPHA2_OF_ALPHA3].map(([a3, a2]) => [a2, a3]));

/** The ISO 3166-1 alpha-2 code of an alpha-3 code, or undefined. */
export const alpha2OfAlpha3 = (code: string): string | undefined =>
  ALPHA2_OF_ALPHA3.get(code.trim().toUpperCase());

/** The ISO 3166-1 alpha-3 code of an alpha-2 code, or undefined. */
export const alpha3OfAlpha2 = (code: string): string | undefined =>
  ALPHA3_OF_ALPHA2.get(code.trim().toUpperCase());
