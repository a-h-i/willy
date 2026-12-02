import { expect, test } from "bun:test";
import { countryCode } from "../src/countries";

test("a code or an English name maps to its alpha-2 code; anything else is undefined", () => {
  expect(countryCode("de")).toBe("DE");
  expect(countryCode("Germany")).toBe("DE");
  expect(countryCode("United States")).toBe("US");
  expect(countryCode("UK")).toBe("GB");
  expect(countryCode("The Netherlands")).toBe("NL");
  expect(countryCode("Czech Republic")).toBe("CZ");
  expect(countryCode("Atlantis")).toBeUndefined();
  expect(countryCode("ZZ")).toBeUndefined();
});

test("a name never resolves to a deprecated or reserved code", () => {
  expect(countryCode("France")).toBe("FR");
  expect(countryCode("United Kingdom")).toBe("GB");
  expect(countryCode("Russia")).toBe("RU");
  expect(countryCode("Serbia")).toBe("RS");
  for (const code of ["FX", "UK", "SU", "YU", "DD", "AC", "QO"]) {
    expect(code === "UK" ? countryCode(code) : countryCode(code)).toBe(
      code === "UK" ? "GB" : undefined,
    );
  }
});

test("common English names resolve", () => {
  expect(countryCode("Turkey")).toBe("TR");
  expect(countryCode("Hong Kong")).toBe("HK");
  expect(countryCode("Myanmar")).toBe("MM");
  expect(countryCode("Bosnia and Herzegovina")).toBe("BA");
});
