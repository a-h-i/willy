import { describe, expect, test } from "bun:test";
import { webOrigin } from "../src/config";

describe("web origin", () => {
  test("is normalised to lower-case scheme and host without a trailing slash", () => {
    expect(webOrigin({ WILLY_WEB_ORIGIN: "HTTPS://Willy.Example:8443/" })).toBe(
      "https://willy.example:8443",
    );
  });

  test("defaults to the local dashboard", () => {
    expect(webOrigin({})).toBe("http://127.0.0.1:5173");
  });

  test("with a path, a query or another scheme is refused", () => {
    for (const value of [
      "https://willy.example/app",
      "https://willy.example/?x=1",
      "ftp://willy.example",
      "willy.example",
    ]) {
      expect(() => webOrigin({ WILLY_WEB_ORIGIN: value })).toThrow("WILLY_WEB_ORIGIN");
    }
  });
});
