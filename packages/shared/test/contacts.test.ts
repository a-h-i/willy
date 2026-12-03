import { describe, expect, test } from "bun:test";
import { nameKey, normaliseUrl, roleKindsOf, scrapeStateOf, urlKind } from "../src/contacts";

describe("contact URLs", () => {
  test("normaliseUrl folds case, www, fragment, trailing slash and utm parameters", () => {
    expect(
      normaliseUrl("HTTPS://WWW.Loman.Example/Team/?utm_source=x&id=7&utm_medium=y#willy"),
    ).toBe("https://loman.example/Team?id=7");
    expect(normaliseUrl("https://loman.example/")).toBe("https://loman.example");
    expect(normaliseUrl("  http://www.loman.example/about/  ")).toBe("http://loman.example/about");
    expect(normaliseUrl("ftp://loman.example/file")).toBeNull();
    expect(normaliseUrl("not a url")).toBeNull();
  });

  test("a linkedin.com or x.com URL is blocked and a GitHub URL is allowed", () => {
    expect(scrapeStateOf("https://linkedin.com/in/willy-loman")).toBe("blocked");
    expect(scrapeStateOf("https://de.linkedin.com/in/willy-loman")).toBe("blocked");
    expect(scrapeStateOf("https://x.com/willy")).toBe("blocked");
    expect(scrapeStateOf("https://twitter.com/willy")).toBe("blocked");
    expect(scrapeStateOf("https://github.com/willy")).toBe("allowed");
    expect(scrapeStateOf("https://notlinkedin.com/willy")).toBe("allowed");
  });

  test("a URL's kind comes from its host, and the company's domain or a subdomain is its site", () => {
    expect(urlKind("https://linkedin.com/in/willy", "loman.example")).toBe("linkedin");
    expect(urlKind("https://twitter.com/willy", "loman.example")).toBe("x");
    expect(urlKind("https://github.com/willy", "loman.example")).toBe("github");
    expect(urlKind("https://loman.example/team", "loman.example")).toBe("company_site");
    expect(urlKind("https://blog.loman.example/team", "loman.example")).toBe("company_site");
    expect(urlKind("https://notloman.example/team", "loman.example")).toBe("other");
  });
});

describe("contact names and roles", () => {
  test("nameKey strips diacritics, case and extra whitespace", () => {
    expect(nameKey("  Wílly   LOMAN ")).toBe("willy loman");
  });

  test("a founder titled CTO is founder and technical", () => {
    expect(roleKindsOf("founder", "Co-founder & CTO")).toEqual(["founder", "technical"]);
    expect(roleKindsOf(undefined, "VP Sales")).toEqual(["sales"]);
  });

  test("a leader with no role and no title is other", () => {
    expect(roleKindsOf(undefined, undefined)).toEqual(["other"]);
    expect(roleKindsOf("other", undefined)).toEqual(["other"]);
    expect(roleKindsOf("ceo", undefined)).toEqual(["executive"]);
  });
});
