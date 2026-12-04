import { describe, expect, test } from "bun:test";
import { judgeSecurityHeaders } from "../src/security-headers";

const OWASP: Record<string, string> = {
  "strict-transport-security": "max-age=63072000; includeSubDomains",
  "content-security-policy":
    "default-src 'self'; form-action 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; upgrade-insecure-requests",
  "x-frame-options": "deny",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), geolocation=()",
};

const judge = (headers: Record<string, string>, https = true) =>
  judgeSecurityHeaders({ host: "acme.io", https, headers });
const without = (...names: string[]) =>
  Object.fromEntries(Object.entries(OWASP).filter(([k]) => !names.includes(k)));
const csp = (value: string, rest: Record<string, string> = without("content-security-policy")) =>
  judge({ ...rest, "content-security-policy": value });

describe("judgeSecurityHeaders", () => {
  test("the OWASP set scores 100 with nothing missing or weak", () => {
    expect(judge(OWASP)).toMatchObject({
      host: "acme.io",
      https: true,
      score: 100,
      missing: [],
      weak: [],
      weaknesses: [],
      cookies: 0,
      leaks: [],
    });
  });

  test("no headers scores 0 with every judged header missing", () => {
    const r = judge({});
    expect(r.score).toBe(0);
    expect(r.missing).toEqual(["hsts", "csp", "frame", "xcto", "referrer", "permissions"]);
  });

  test("an http response puts hsts in missing with hsts:no-https", () => {
    const r = judge(OWASP, false);
    expect(r.missing).toContain("hsts");
    expect(r.weak).not.toContain("hsts");
    expect(r.weaknesses).toContain("hsts:no-https");
    expect(r.https).toBe(false);
  });

  test("hsts below one year is short; one year without includeSubDomains is weak only for that", () => {
    const hsts = (v: string) => judge({ ...OWASP, "strict-transport-security": v });
    expect(hsts("max-age=86400; includeSubDomains").weaknesses).toEqual(["hsts:short-max-age"]);
    expect(hsts("max-age=31536000").weaknesses).toEqual(["hsts:no-include-subdomains"]);
    expect(hsts("includeSubDomains").weaknesses).toEqual(["hsts:short-max-age"]);
  });

  test("a weak header counts half and the score rounds", () => {
    const r = judge({
      ...without("permissions-policy"),
      "content-security-policy":
        "default-src 'self'; script-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
    });
    expect(r).toMatchObject({
      score: 78,
      weak: ["csp"],
      weaknesses: ["csp:unsafe-inline"],
      missing: ["permissions"],
    });
  });

  test("values are matched case-insensitively", () => {
    const r = judge({
      "strict-transport-security": "Max-Age=63072000; includeSubdomains",
      "content-security-policy": "Default-Src 'self'; Frame-Ancestors 'NONE'",
      "x-frame-options": "SAMEORIGIN",
      "x-content-type-options": "NoSniff",
      "referrer-policy": "No-Referrer",
      "permissions-policy": "camera=()",
      "set-cookie": "sid=1; secure; httponly; SameSite=none",
    });
    expect(r).toMatchObject({ score: 100, weak: [], weaknesses: [], cookies: 1 });
    expect(
      csp("default-src 'self'; script-src 'self' 'UNSAFE-INLINE'; frame-ancestors 'none'")
        .weaknesses,
    ).toContain("csp:unsafe-inline");
  });

  test("unsafe-inline with a nonce or hash is not a weakness", () => {
    const r = csp(
      "default-src 'self'; script-src 'self' 'unsafe-inline' 'nonce-abc'; frame-ancestors 'none'",
    );
    expect(r.weaknesses).not.toContain("csp:unsafe-inline");
    const h = csp(
      "default-src 'self'; script-src 'unsafe-inline' 'sha256-abc='; frame-ancestors 'none'",
    );
    expect(h.weaknesses).not.toContain("csp:unsafe-inline");
  });

  test("script-src is judged before default-src", () => {
    const r = csp("default-src *; script-src 'self'; frame-ancestors 'none'");
    expect(r.weaknesses).not.toContain("csp:wildcard");
  });

  test("csp wildcards, http sources and unsafe-eval are each named", () => {
    const r = csp(
      "default-src 'self'; script-src * https: data: http://cdn.x 'unsafe-eval'; frame-ancestors 'none'",
    );
    expect(r.weaknesses).toEqual(
      expect.arrayContaining(["csp:wildcard", "csp:insecure-source", "csp:unsafe-eval"]),
    );
  });

  test("a csp without default-src or frame-ancestors names both", () => {
    const r = csp("script-src 'self'");
    expect(r.weaknesses).toEqual(
      expect.arrayContaining(["csp:no-default-src", "csp:no-frame-ancestors"]),
    );
  });

  test("with two policies a weakness counts only when both have it", () => {
    const r = csp(
      "default-src 'self' 'unsafe-inline' 'unsafe-eval'; frame-ancestors 'none', default-src 'self' 'unsafe-eval'; frame-ancestors 'none'",
    );
    expect(r.weaknesses).toContain("csp:unsafe-eval");
    expect(r.weaknesses).not.toContain("csp:unsafe-inline");
  });

  test("only a report-only policy is weak csp:report-only", () => {
    const r = judge({
      ...without("content-security-policy", "x-frame-options"),
      "content-security-policy-report-only": "default-src *",
    });
    expect(r.weak).toContain("csp");
    expect(r.weaknesses).toEqual(["csp:report-only"]);
  });

  test("report-only frame-ancestors does not cover framing", () => {
    const r = judge({
      ...without("content-security-policy", "x-frame-options"),
      "content-security-policy-report-only": "frame-ancestors 'none'",
    });
    expect(r.missing).toContain("frame");
  });

  test("with an enforced and a report-only policy only the enforced one is judged", () => {
    const r = judge({
      ...without("x-frame-options"),
      "content-security-policy-report-only": "default-src *",
    });
    expect(r.weaknesses).toEqual([]);
    expect(r.missing).toEqual([]);
    expect(r.weak).toEqual([]);
  });

  test("frame-ancestors without * covers a missing x-frame-options", () => {
    const r = judge(without("x-frame-options"));
    expect(r.missing).not.toContain("frame");
    expect(r.weak).not.toContain("frame");
  });

  test("allow-from is frame:invalid-xfo and a * ancestor is frame:wildcard-ancestors", () => {
    const bare = without("x-frame-options", "content-security-policy");
    const xfo = judge({ ...bare, "x-frame-options": "ALLOW-FROM https://x.example" });
    expect(xfo.weak).toContain("frame");
    expect(xfo.weaknesses).toContain("frame:invalid-xfo");
    const wild = judge({
      ...bare,
      "content-security-policy": "default-src 'self'; frame-ancestors *",
    });
    expect(wild.weak).toContain("frame");
    expect(wild.weaknesses).toContain("frame:wildcard-ancestors");
  });

  test("a wildcard frame-ancestors overrides x-frame-options", () => {
    for (const ancestors of ["*", "https:", "http:"]) {
      const r = judge({
        ...OWASP,
        "x-frame-options": "DENY",
        "content-security-policy": `default-src 'self'; frame-ancestors ${ancestors}`,
      });
      expect(r.weak).toContain("frame");
      expect(r.weaknesses).toContain("frame:wildcard-ancestors");
    }
  });

  test("x-content-type-options other than nosniff is xcto:invalid", () => {
    const r = judge({ ...OWASP, "x-content-type-options": "sniff" });
    expect(r.weak).toEqual(["xcto"]);
    expect(r.weaknesses).toEqual(["xcto:invalid"]);
  });

  test("in a referrer list the last known token wins", () => {
    const ref = (v: string) => judge({ ...OWASP, "referrer-policy": v });
    expect(ref("unsafe-url, strict-origin-when-cross-origin").weaknesses).toEqual([]);
    expect(ref("no-referrer, unsafe-url").weaknesses).toEqual(["referrer:unsafe-url"]);
    expect(ref("no-referrer-when-downgrade").weaknesses).toEqual([
      "referrer:no-referrer-when-downgrade",
    ]);
  });

  test("cookies are counted across Expires dates and judged", () => {
    const r = judge({
      ...OWASP,
      "set-cookie":
        "sid=1; Expires=Thu, 01 Jan 2027 00:00:00 GMT; Path=/, _ga=2; Secure; SameSite=None, pref=3; Secure",
    });
    expect(r.cookies).toBe(3);
    expect(r.weak).toContain("cookies");
    expect(r.weaknesses).toContain("cookie:no-secure");
    expect(r.weaknesses).toContain("cookie:no-httponly");
    expect(r.weaknesses).not.toContain("cookie:samesite-none-insecure");
    expect(r.score).toBe(100);
  });

  test("SameSite=None without Secure is cookie:samesite-none-insecure", () => {
    const r = judge({ ...OWASP, "set-cookie": "pref=1; HttpOnly; SameSite=None" });
    expect(r.weaknesses).toContain("cookie:samesite-none-insecure");
  });

  test("cookie:no-httponly is only for session-like names", () => {
    const has = (c: string) =>
      judge({ ...OWASP, "set-cookie": c }).weaknesses.includes("cookie:no-httponly");
    expect(has("analytics=1; Secure")).toBe(false);
    expect(has("csrftoken=1; Secure")).toBe(false);
    expect(has("auth_token=1; Secure")).toBe(true);
  });

  test("versioned banners from the OWASP remove list are leaks", () => {
    const r = judge({
      ...OWASP,
      server: "nginx/1.24.0",
      "x-powered-by": "PHP/7.4.33",
      via: "1.1 varnish",
    });
    expect(r.leaks).toEqual(["server", "x-powered-by"]);
    expect(judge({ ...OWASP, server: "cloudflare" }).leaks).toEqual([]);
  });

  test("an empty x-content-type-options is missing", () => {
    expect(judge({ ...OWASP, "x-content-type-options": "" }).missing).toContain("xcto");
  });

  test("an empty policy in a comma-joined csp does not hide the real policy's weaknesses", () => {
    const r = csp("default-src 'self' 'unsafe-inline'; frame-ancestors 'none',");
    expect(r.weaknesses).toContain("csp:unsafe-inline");
  });

  test("a referrer-policy with no known token is missing", () => {
    expect(judge({ ...OWASP, "referrer-policy": "foo" }).missing).toContain("referrer");
  });

  test("an empty permissions-policy is missing", () => {
    expect(judge({ ...OWASP, "permissions-policy": "" }).missing).toContain("permissions");
  });

  test("header names are matched case-insensitively", () => {
    const upper = Object.fromEntries(
      Object.entries(OWASP).map(([name, value]) => [name.toUpperCase(), value]),
    );
    expect(judge(upper)).toMatchObject({ score: 100, missing: [], weak: [], weaknesses: [] });
  });
});
