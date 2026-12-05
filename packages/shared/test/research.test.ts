import { describe, expect, test } from "bun:test";
import { BriefSourceSchema, parseBrief } from "../src/research";

describe("parseBrief", () => {
  test("numbers distinct links and rewrites them to wN", () => {
    const { text, sources } = parseBrief(
      "A [Acme](https://acme.io/a). B [Acme](https://acme.io/a) and [TC](https://tc.com/x).",
    );
    expect(text).toBe("A [w1]. B [w1] and [w2].");
    expect(sources).toEqual([
      { n: 1, url: "https://acme.io/a", title: "Acme", citedText: "A [w1]." },
      { n: 2, url: "https://tc.com/x", title: "TC", citedText: "B [w1] and [w2]." },
    ]);
  });

  test("keeps only http and https links", () => {
    const { text, sources } = parseBrief(
      "[x](javascript:alert(1)) [y](data:text/html,hi) [z](/rel)",
    );
    expect(text).toBe("x y z");
    expect(sources).toEqual([]);
  });

  test("stops numbering at 20 sources", () => {
    const brief = Array.from({ length: 25 }, (_, i) => `[s${i + 1}](https://e.com/${i + 1})`).join(
      " ",
    );
    const { text, sources } = parseBrief(brief);
    expect(sources).toHaveLength(20);
    expect(text.endsWith("[w20] s21 s22 s23 s24 s25")).toBe(true);
  });

  test("trims a long title, cited sentence and brief to the schema limits", () => {
    const long = parseBrief(`${"word ".repeat(140)}[${"t".repeat(400)}](https://e.com/a).`);
    expect(long.sources[0]?.title).toHaveLength(300);
    expect(long.sources[0]?.citedText).toHaveLength(500);
    expect(() => BriefSourceSchema.array().parse(long.sources)).not.toThrow();
    expect(parseBrief("x".repeat(25_000)).text).toHaveLength(20_000);
    const late = parseBrief(`${"x".repeat(20_000)} [Late](https://e.com/late).`);
    expect(late.sources).toEqual([]);
  });
});

describe("parseBrief with web citations", () => {
  const cite = (url: string, start: number, end: number, title = "T") => ({
    type: "url_citation",
    url_citation: { url, title, start_index: start, end_index: end },
  });

  test("accepts a full-width bracket as a link opener", () => {
    const { text, sources } = parseBrief(
      "Serafis is in YC 【Serafis | Y Combinator](https://www.ycombinator.com/companies/serafis).",
    );
    expect(text).toBe("Serafis is in YC [w1].");
    expect(sources).toEqual([
      {
        n: 1,
        url: "https://www.ycombinator.com/companies/serafis",
        title: "Serafis | Y Combinator",
        citedText: "Serafis is in YC [w1].",
      },
    ]);
  });

  test("marks each annotation's span end, numbering URLs by first appearance", () => {
    const content = "Acme sells ovens. It raised funds. It hires.";
    const { text, sources } = parseBrief(content, [
      cite("https://tc.com/x", 18, 33, "TC"),
      cite("https://acme.io/a", 0, 16, "Acme"),
      cite("https://acme.io/a", 0, 16, "Acme again"),
      cite("https://acme.io/a", 35, 43, "Acme"),
    ]);
    expect(text).toBe("Acme sells ovens[w1]. It raised funds[w2]. It hires[w1].");
    expect(sources).toEqual([
      { n: 1, url: "https://acme.io/a", title: "Acme", citedText: "Acme sells ovens[w1]." },
      { n: 2, url: "https://tc.com/x", title: "TC", citedText: "It raised funds[w2]." },
    ]);
  });

  test("shares numbers between inline links and annotations", () => {
    const content = "Acme sells ovens [Acme](https://acme.io/a). It raised funds.";
    const { text, sources } = parseBrief(content, [
      cite("https://tc.com/x", 44, 59, "TC"),
      cite("https://acme.io/a", 44, 59, "Acme"),
    ]);
    expect(text).toBe("Acme sells ovens [w1]. It raised funds[w2][w1].");
    expect(sources.map((s) => [s.n, s.url])).toEqual([
      [1, "https://acme.io/a"],
      [2, "https://tc.com/x"],
    ]);
  });

  test("ignores annotations with a bad span or URL and clamps a span past the end", () => {
    const content = "Acme sells ovens.";
    const { text, sources } = parseBrief(content, [
      cite("https://a.io/1", 10, 4),
      cite("https://a.io/2", -1, 4),
      cite("https://a.io/3", 0, 4.5),
      cite("javascript:alert(1)", 0, 4),
      cite("not a url", 0, 4),
      {
        type: "file_citation",
        url_citation: { url: "https://a.io/4", start_index: 0, end_index: 4 },
      },
      { type: "url_citation" },
      null,
      cite("https://a.io/ok", 0, 500, "Ok"),
    ]);
    expect(text).toBe("Acme sells ovens.[w1]");
    expect(sources.map((s) => [s.url, s.title])).toEqual([["https://a.io/ok", "Ok"]]);
  });

  test("moves an annotation ending inside an inline link to just after the link", () => {
    const { text, sources } = parseBrief(
      "See [Acme](https://acme.io/a). Next 【TC](https://tc.com/x).",
      [cite("https://z.io/1", 0, 12, "Z1"), cite("https://z.io/2", 0, 50, "Z2")],
    );
    expect(text).toBe("See [w1][w2]. Next [w3][w4].");
    expect(sources.map((s) => [s.url, s.title])).toEqual([
      ["https://acme.io/a", "Acme"],
      ["https://z.io/1", "Z1"],
      ["https://tc.com/x", "TC"],
      ["https://z.io/2", "Z2"],
    ]);
  });

  test("counts annotation indexes in code points", () => {
    const content = "Zürich 🚀 firm. Next.";
    const { text } = parseBrief(content, [cite("https://z.ch/", 0, 13)]);
    expect(text).toBe("Zürich 🚀 firm[w1]. Next.");
  });

  test("stops numbering annotation sources at 20", () => {
    const content = "x".repeat(30);
    const { sources } = parseBrief(
      content,
      Array.from({ length: 25 }, (_, i) => cite(`https://e.com/${i}`, i, i + 1)),
    );
    expect(sources).toHaveLength(20);
  });
});
