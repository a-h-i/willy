import type {
  Insights,
  Median,
  ServiceRow,
  SignalRow,
  SignalsSection,
  SourceRow,
} from "@willy/shared";

const SOURCE_ID = "6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8a11";
const SERVICE_ID = "0b1d6f4e-6a52-4c71-9a0e-3d2f8c1a7b01";

export const median = (days: number | null, of: number): Median => ({ days, of });

export function sourceRow(over: Partial<SourceRow> = {}): SourceRow {
  return {
    sourceId: SOURCE_ID,
    name: "YC directory",
    admitted: 412,
    ready: 46,
    contacted: 30,
    inTalks: 12,
    won: 7,
    toReady: median(2.1, 46),
    toClose: median(34, 7),
    ...over,
  };
}

export function serviceRow(over: Partial<ServiceRow> = {}): ServiceRow {
  return {
    serviceId: SERVICE_ID,
    slug: "data-sovereignty",
    name: "Data sovereignty",
    ready: 20,
    contacted: 15,
    replied: 6,
    talking: 3,
    won: 2,
    wonPitched: 2,
    lost: 1,
    toClose: median(20, 2),
    fitBands: [
      { band: "under_60", contacted: 0, won: 0 },
      { band: "60_79", contacted: 0, won: 0 },
      { band: "80_plus", contacted: 0, won: 0 },
    ],
    ...over,
  };
}

export function insights(over: Partial<Insights> = {}): Insights {
  return { sources: [sourceRow()], services: { rows: [serviceRow()], unlistedWon: 0 }, ...over };
}

export function signalRow(over: Partial<SignalRow> = {}): SignalRow {
  return {
    feature: "hosting:hetzner",
    leads: 31,
    replied: 13,
    won: 3,
    leadsWithout: 40,
    repliedWithout: 13,
    wonWithout: 3,
    replyDeltaPts: 9,
    winDeltaPts: -4,
    ...over,
  };
}

export function signals(over: Partial<SignalsSection> = {}): SignalsSection {
  return { rows: [signalRow()], base: 71, withoutEvidence: 0, ...over };
}
