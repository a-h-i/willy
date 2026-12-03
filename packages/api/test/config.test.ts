import { describe, expect, test } from "bun:test";
import { loadConfig, webOrigin } from "../src/config";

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

describe("nats", () => {
  const env = {
    WILLY_NATS_URL: "nats://127.0.0.1:55436",
    WILLY_NATS_WS_URL: "ws://127.0.0.1:55437",
    WILLY_NATS_SIGNING_SEED: "SA-test-seed",
    WILLY_NATS_ACCOUNT: "A-test-account",
  };

  test("is set when its URLs, signing seed and account are all set", () => {
    expect(loadConfig(env).nats).toEqual({
      url: "nats://127.0.0.1:55436",
      wsUrl: "ws://127.0.0.1:55437",
      signingSeed: "SA-test-seed",
      account: "A-test-account",
    });
  });

  test("is off when any of them is missing", () => {
    for (const name of Object.keys(env)) {
      expect(loadConfig({ ...env, [name]: "" }).nats).toBeNull();
    }
  });
});
