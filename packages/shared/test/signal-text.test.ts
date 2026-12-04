import { describe, expect, test } from "bun:test";
import { renderSignalValue, SIGNAL_LABELS } from "../src/signal-text";
import type { Signal } from "../src/signals";

const render = (type: Signal["type"], value: unknown) =>
  renderSignalValue({
    type,
    step: "http",
    url: "https://acme.io",
    observedAt: "2026-12-01T00:00:00.000Z",
    strength: "strong",
    value,
  } as Signal);

const headers = {
  host: "app.acme.io",
  https: true,
  score: 45,
  missing: [],
  weak: [],
  weaknesses: [],
  cookies: 0,
  leaks: [],
};
const tls = { host: "acme.io", protocol: "tls1.3", weaknesses: [] as string[] };

describe("security signal text", () => {
  test("labels", () => {
    expect(SIGNAL_LABELS.security_headers).toBe("Security headers");
    expect(SIGNAL_LABELS.tls_host).toBe("TLS");
    expect(SIGNAL_LABELS.email_auth).toBe("Email authentication");
    expect(SIGNAL_LABELS.dnssec).toBe("DNSSEC");
    expect(SIGNAL_LABELS.security_txt).toBe("security.txt");
    expect(SIGNAL_LABELS.eol_software).toBe("End-of-life software");
  });

  test("security headers lead with the host and score, then what is missing, weak and leaked", () => {
    expect(
      render("security_headers", {
        ...headers,
        missing: ["csp", "permissions"],
        weak: ["hsts"],
        weaknesses: ["hsts:short-max-age"],
      }),
    ).toBe("app.acme.io 45/100 · missing CSP, Permissions · weak HSTS (short-max-age)");
    expect(render("security_headers", { ...headers, score: 100 })).toBe("app.acme.io 100/100");
    expect(render("security_headers", { ...headers, leaks: ["server", "x-powered-by"] })).toBe(
      "app.acme.io 45/100 · leaks server, x-powered-by",
    );
  });

  test("header keys read as names", () => {
    expect(
      render("security_headers", {
        ...headers,
        missing: ["frame", "xcto", "referrer"],
        weak: ["cookies"],
        weaknesses: ["cookie:no-secure"],
      }),
    ).toBe("app.acme.io 45/100 · missing framing, nosniff, Referrer · weak cookies (no-secure)");
  });

  test("tls shows protocol, expiry and what the host still accepts", () => {
    expect(
      render("tls_host", { ...tls, daysLeft: 41, weaknesses: ["tls:legacy-1.1", "tls:3des"] }),
    ).toBe("acme.io TLS 1.3 · expires in 41 days · accepts TLS 1.1, 3DES");
    expect(render("tls_host", { ...tls, daysLeft: 1 })).toBe("acme.io TLS 1.3 · expires in 1 day");
    expect(render("tls_host", { ...tls, daysLeft: -3 })).toBe(
      "acme.io TLS 1.3 · expired 3 days ago",
    );
    expect(render("tls_host", tls)).toBe("acme.io TLS 1.3");
    expect(render("tls_host", { ...tls, weaknesses: ["tls:legacy-1.0", "tls:cbc-sha1"] })).toBe(
      "acme.io TLS 1.3 · accepts TLS 1.0, CBC-SHA1",
    );
  });

  test("email authentication", () => {
    expect(render("email_auth", { dmarc: "none", spf: "softfail" })).toBe(
      "DMARC none · SPF softfail",
    );
    expect(render("email_auth", { dmarc: "quarantine", dmarcPct: 50, spf: "hardfail" })).toBe(
      "DMARC quarantine (pct 50) · SPF hardfail",
    );
    expect(render("email_auth", { spf: "redirect" })).toBe("DMARC unknown · SPF redirect");
  });

  test("dnssec", () => {
    expect(render("dnssec", { signed: true })).toBe("signed");
    expect(render("dnssec", { signed: false })).toBe("not signed");
  });

  test("security.txt", () => {
    expect(
      render("security_txt", { host: "acme.io", present: false, expired: false, contact: false }),
    ).toBe("none on acme.io");
    expect(
      render("security_txt", {
        host: "security.other.example",
        present: true,
        expired: true,
        contact: false,
      }),
    ).toBe("present on security.other.example · no contact · expired");
    expect(
      render("security_txt", { host: "acme.io", present: true, expired: false, contact: true }),
    ).toBe("present on acme.io");
  });

  test("end-of-life software", () => {
    const eol = { host: "acme.io", product: "php", version: "7.4.33", cycle: "7.4", isEol: true };
    expect(render("eol_software", { ...eol, eolFrom: "2022-11-28" })).toBe(
      "php 7.4.33 on acme.io · end of life since 2022-11-28",
    );
    expect(render("eol_software", eol)).toBe("php 7.4.33 on acme.io · end of life");
    expect(render("eol_software", { ...eol, isEol: false })).toBe(
      "php 7.4.33 on acme.io · supported",
    );
  });
});

describe("trait signal text", () => {
  test("a trait signal reads as its label and answer", () => {
    expect(render("trait", { trait: "usesLlmApis", answer: "yes", sources: [] })).toBe(
      "Uses LLM APIs: yes",
    );
    expect(render("trait", { trait: "compliance", answer: "soc2", sources: [] })).toBe(
      "Compliance pressure: SOC 2",
    );
    expect(render("trait", { trait: "stage", answer: "series_a", sources: [] })).toBe(
      "Stage: Series A",
    );
    expect(SIGNAL_LABELS.trait).toBe("Trait");
  });
});
