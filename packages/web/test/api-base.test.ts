import { describe, expect, test } from "bun:test";
import { resolveApiBase } from "../src/api";

describe("resolveApiBase", () => {
  test("defaults to the local API when no URL is configured", () => {
    expect(resolveApiBase(undefined, "http://127.0.0.1:5173")).toBe("http://127.0.0.1:8787");
  });

  test("keeps an absolute URL as it is, without a trailing slash", () => {
    expect(resolveApiBase("https://api.example.com/", "https://willy.example.com")).toBe(
      "https://api.example.com",
    );
  });

  test("resolves a path against the page's origin", () => {
    expect(resolveApiBase("/api", "https://willy.example.com")).toBe(
      "https://willy.example.com/api",
    );
  });
});
