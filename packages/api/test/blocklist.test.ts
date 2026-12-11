import { describe, expect, test } from "bun:test";
import { isBlocklisted } from "../src/companies/blocklist";

describe("isBlocklisted", () => {
  test("matches by registrable domain", () => {
    expect(isBlocklisted("www.acme.example", ["acme.example"])).toBe(true);
  });

  test("blocklist entries are resolved to registrable domains", () => {
    expect(isBlocklisted("acme.example", ["https://www.acme.example"])).toBe(true);
  });

  test("another domain is not blocklisted", () => {
    expect(isBlocklisted("other.example", ["acme.example"])).toBe(false);
  });
});
