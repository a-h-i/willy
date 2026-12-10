import { describe, expect, test } from "bun:test";
import type { Signal } from "@willy/shared";
import { FindingSchema } from "@willy/shared/engine";
import { signalsToFindings } from "../src/plugins/enrich/findings";

const NOW = new Date("2026-12-01T00:00:00.000Z");
const base = { observedAt: "2026-11-30T10:00:00.000Z", strength: "strong" as const };
const options = {
  group: "dns",
  single: ["email_auth", "dnssec"],
  owned: ["mx_provider"],
  fallbackUrl: "https://acme.example",
  now: NOW,
};

const mx = (provider: string, over: Partial<Signal> = {}) =>
  ({
    type: "mx_provider",
    step: "dns",
    url: "https://acme.example",
    ...base,
    value: { provider },
    ...over,
  }) as Signal;

describe("signalsToFindings", () => {
  test("signals of a list type become one finding with an item each, citing the first item's url", () => {
    const out = signalsToFindings(
      [
        mx("Google", { evidence: "MX 1 aspmx.l.google.com", url: "https://mx.acme.example" }),
        mx("Fastmail", { observedAt: "2026-11-30T12:00:00.000Z" }),
      ],
      options,
    );
    expect(out).toEqual([
      {
        kind: "dns.mx_provider",
        value: {
          items: [
            {
              provider: "Google",
              url: "https://mx.acme.example",
              strength: "strong",
              evidence: "MX 1 aspmx.l.google.com",
            },
            { provider: "Fastmail", url: "https://acme.example", strength: "strong" },
          ],
        },
        source: { url: "https://mx.acme.example" },
        seenAt: "2026-11-30T12:00:00.000Z",
      },
    ]);
  });

  test("a single type keeps the signal's value and strength and quotes its evidence", () => {
    const out = signalsToFindings(
      [
        {
          type: "email_auth",
          step: "dns",
          url: "https://acme.example/dmarc",
          ...base,
          strength: "medium",
          evidence: "v=DMARC1; p=reject",
          value: { dmarc: "reject", spf: "hardfail" },
        } as Signal,
      ],
      options,
    );
    expect(out[0]).toEqual({
      kind: "dns.email_auth",
      value: { dmarc: "reject", spf: "hardfail", strength: "medium" },
      source: { url: "https://acme.example/dmarc", quote: "v=DMARC1; p=reject" },
      seenAt: base.observedAt,
    });
  });

  test("a second signal of a single type is dropped and counted in the log", () => {
    const logs: string[] = [];
    const dnssec = (signed: boolean) =>
      ({
        type: "dnssec",
        step: "dns",
        url: "https://acme.example",
        ...base,
        value: { signed },
      }) as Signal;
    const out = signalsToFindings([dnssec(true), dnssec(false)], {
      ...options,
      log: (m) => logs.push(m),
    });
    expect(out.filter((f) => f.kind === "dns.dnssec")).toHaveLength(1);
    expect(out[0]?.value).toEqual({ signed: true, strength: "strong" });
    expect(logs).toEqual(["dns.dnssec: 1 further signal dropped"]);
  });

  test("an owned list kind with no signal is answered with an empty list citing the fallback url", () => {
    const out = signalsToFindings([], options);
    expect(out).toEqual([
      {
        kind: "dns.mx_provider",
        value: { items: [] },
        source: { url: "https://acme.example" },
        seenAt: NOW.toISOString(),
      },
    ]);
  });

  test("a signal url that is not http(s) is replaced by the fallback", () => {
    const out = signalsToFindings([mx("Google", { url: "dns:acme.example" })], options);
    expect(out[0]?.source.url).toBe("https://acme.example");
    expect(out[0]?.value).toMatchObject({ items: [{ url: "https://acme.example" }] });
  });

  test("findings pass the finding schema and hold only JSON", () => {
    const out = signalsToFindings(
      [mx("Google", { evidence: undefined } as Partial<Signal>)],
      options,
    );
    for (const finding of out) expect(FindingSchema.safeParse(finding).success).toBe(true);
    expect(JSON.parse(JSON.stringify(out))).toEqual(out);
  });
});
