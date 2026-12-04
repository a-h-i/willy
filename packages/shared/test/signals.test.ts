import { expect, test } from "bun:test";
import { SignalSchema, signalKey } from "../src/signals";

const base = {
  step: "dns",
  url: "https://example.com",
  observedAt: "2026-01-01T00:00:00.000Z",
  strength: "strong",
};

test("signal union accepts a valid signal", () => {
  expect(
    SignalSchema.safeParse({ ...base, type: "mx_provider", value: { provider: "google" } }).success,
  ).toBe(true);
});

test("signal union rejects unknown type and wrong value shape", () => {
  expect(SignalSchema.safeParse({ ...base, type: "nope", value: {} }).success).toBe(false);
  expect(
    SignalSchema.safeParse({ ...base, type: "mx_provider", value: { vendor: "x" } }).success,
  ).toBe(false);
  expect(
    SignalSchema.safeParse({
      ...base,
      type: "job_post",
      value: { board: "indeed", title: "t", keywords: [] },
    }).success,
  ).toBe(false);
});

const factBase = { ...base, step: "facts", strength: "medium" };
const provenance = { provider: "wikidata", sources: ["https://www.wikidata.org/wiki/Q1"] };

test("each fact, leader and post signal parses", () => {
  const values = [
    ["team_size", { count: 2000, min: 1001, max: 5000, asOf: "2025-06-01", ...provenance }],
    ["headquarters", { country: "PT", city: "Lisbon", ...provenance }],
    ["founded", { year: 2019, ...provenance }],
    ["leader", { name: "Ada Lovelace", role: "founder", ...provenance }],
    [
      "post",
      { platform: "hn", title: "Launch", role: "unknown", publishedAt: "2026-11-01T00:00:00.000Z" },
    ],
  ] as const;
  for (const [type, value] of values) {
    expect(SignalSchema.safeParse({ ...factBase, type, value }).success).toBe(true);
  }
});

test("a team size of 0, a lower-case country and zero or six sources are refused", () => {
  const parse = (type: string, value: object) =>
    SignalSchema.safeParse({ ...factBase, type, value }).success;
  expect(parse("team_size", { count: 0, ...provenance })).toBe(false);
  expect(parse("headquarters", { country: "pt", ...provenance })).toBe(false);
  expect(parse("founded", { year: 2019, provider: "wikidata", sources: [] })).toBe(false);
  expect(
    parse("founded", {
      year: 2019,
      provider: "wikidata",
      sources: Array(6).fill("https://a.example"),
    }),
  ).toBe(false);
  expect(parse("founded", { year: 1799, ...provenance })).toBe(false);
});

const sec = (type: string, value: unknown, url = "https://acme.io") => ({
  ...base,
  type,
  value,
  url,
});
const headersValue = {
  host: "App.Acme.io",
  https: true,
  score: 45,
  missing: ["csp"],
  weak: ["hsts"],
  weaknesses: ["hsts:short-max-age"],
  cookies: 0,
  leaks: [],
};

test("each security signal parses and keys by its identity", () => {
  const samples = [
    sec("security_headers", headersValue),
    sec("tls_host", { host: "acme.io", protocol: "tls1.3", weaknesses: [] }),
    sec("tls_host", {
      host: "acme.io",
      protocol: "tls1.2",
      notAfter: "2027-01-01T00:00:00.000Z",
      daysLeft: 20,
      weaknesses: ["tls:3des"],
    }),
    sec("email_auth", { dmarc: "none", spf: "softfail" }),
    sec("email_auth", { spf: "missing" }),
    sec("dnssec", { signed: false }),
    sec("security_txt", { host: "other.example", present: true, expired: false, contact: true }),
    sec("eol_software", {
      host: "acme.io",
      product: "php",
      version: "7.4.33",
      cycle: "7.4",
      isEol: true,
      eolFrom: "2022-11-28",
    }),
  ];
  for (const s of samples) expect(SignalSchema.safeParse(s).success).toBe(true);
  const url = "https://acme.io";
  expect(signalKey({ type: "security_headers", url, value: headersValue as never })).toBe(
    "security_headers:app.acme.io",
  );
  expect(
    signalKey({
      type: "tls_host",
      url,
      value: { host: "acme.io", protocol: "tls1.3", weaknesses: [] },
    }),
  ).toBe("tls_host:acme.io");
  expect(signalKey({ type: "email_auth", url, value: { dmarc: "none", spf: "softfail" } })).toBe(
    "email_auth:",
  );
  expect(
    signalKey({
      type: "security_txt",
      url,
      value: { host: "other.example", present: true, expired: false, contact: true },
    }),
  ).toBe("security_txt:");
  expect(signalKey({ type: "dnssec", url, value: { signed: true } })).toBe("dnssec:");
  expect(
    signalKey({
      type: "eol_software",
      url,
      value: { host: "acme.io", product: "php", version: "7.4.33", cycle: "7.4", isEol: true },
    }),
  ).toBe("eol_software:php|acme.io");
});

test("a score over 100, an unknown header key and an unknown dmarc policy are refused", () => {
  expect(
    SignalSchema.safeParse(sec("security_headers", { ...headersValue, score: 101 })).success,
  ).toBe(false);
  expect(
    SignalSchema.safeParse(sec("security_headers", { ...headersValue, missing: ["nope"] })).success,
  ).toBe(false);
  expect(
    SignalSchema.safeParse(sec("email_auth", { dmarc: "strict", spf: "pass-all" })).success,
  ).toBe(false);
});

test("a trait signal keys on its answer", () => {
  const value = { trait: "usesLlmApis", answer: "yes", sources: ["https://acme.io"] };
  const signal = { ...base, step: "research", strength: "medium", type: "trait", value };
  expect(SignalSchema.safeParse(signal).success).toBe(true);
  expect(signalKey(SignalSchema.parse(signal))).toBe("trait:usesLlmApis:yes");
  expect(SignalSchema.safeParse({ ...signal, value: { ...value, answer: "maybe" } }).success).toBe(
    false,
  );
  expect(
    SignalSchema.safeParse({
      ...signal,
      value: { trait: "compliance", answer: "yes", sources: [] },
    }).success,
  ).toBe(false);
});
