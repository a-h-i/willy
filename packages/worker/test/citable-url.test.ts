import { describe, expect, test } from "bun:test";
import { citableUrl } from "../src/plugins/enrich/findings";

const FALLBACK = "https://acme.example";

describe("citableUrl", () => {
  test("keeps an http(s) URL a finding may cite", () => {
    expect(citableUrl("https://acme.example/a?b=1", FALLBACK)).toBe("https://acme.example/a?b=1");
  });

  test("falls back for what the finding schema refuses", () => {
    for (const url of ["http:foo", "ftp://acme.example/", "not a url", "", null, undefined]) {
      expect(citableUrl(url, FALLBACK)).toBe(FALLBACK);
    }
    expect(citableUrl(`https://acme.example/${"a".repeat(2100)}`, FALLBACK)).toBe(FALLBACK);
  });
});
