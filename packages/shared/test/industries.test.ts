import { describe, expect, test } from "bun:test";
import { keywordText } from "../src/industries";
import { BT10_LABELS, CPV_LABELS, cpvLabel } from "../src/tenders";

describe("keywordText", () => {
  test("trims, collapses whitespace and cuts to 80; under 2 characters is null", () => {
    expect(keywordText("  cold \n\t chain ")).toBe("cold chain");
    expect(keywordText(`${"a".repeat(79)} b`)).toBe("a".repeat(79));
    expect(keywordText(" x ")).toBeNull();
    expect(keywordText("   ")).toBeNull();
    expect(keywordText("ΑΕ")).toBe("ΑΕ");
  });
});

describe("tender labels", () => {
  test("every BT-10 code and the BT-610 codes TED merges have a label", () => {
    for (const code of [
      "defence",
      "econ-aff",
      "education",
      "env-pro",
      "gen-pub",
      "hc-am",
      "health",
      "pub-os",
      "rcr",
      "soc-pro",
      "rail",
      "electricity",
      "water",
      "gas-heat",
      "port",
      "post",
      "airport",
      "gas-oil",
      "urttb",
    ]) {
      expect(BT10_LABELS[code]).toBeString();
    }
    expect(BT10_LABELS["gen-pub"]).toBe("General public services");
  });

  test("a CPV code takes the label of its longest labelled prefix, within the selected divisions only", () => {
    expect(cpvLabel("72415000")).toBe(CPV_LABELS["72415000"] as string);
    expect(cpvLabel("72267100")).toBe("Software maintenance and repair services");
    expect(cpvLabel("72590000")).toBe("Computer-related services");
    expect(cpvLabel("48000000")).toBe("Software package and information systems");
    expect(cpvLabel("45000000")).toBeUndefined();
    for (const code of Object.keys(CPV_LABELS)) {
      expect(["30", "48", "50", "64", "72", "79"]).toContain(code.slice(0, 2));
      expect(code).toMatch(/^\d{8}$/);
    }
  });
});
