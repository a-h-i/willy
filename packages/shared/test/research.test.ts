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
