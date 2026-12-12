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

describe("oidc", () => {
  const env = {
    WILLY_OIDC_ISSUER: "https://login.example/tenant/v2.0",
    WILLY_OIDC_CLIENT_ID: "willy-client",
    WILLY_OIDC_CLIENT_SECRET: "client-secret",
  };

  test("is off without an issuer, and password sign-in is on by default and with 1", () => {
    const config = loadConfig({});
    expect(config.oidc).toBeNull();
    expect(config.passwordLogin).toBe(true);
    expect(loadConfig({ WILLY_PASSWORD_LOGIN: "1" }).passwordLogin).toBe(true);
  });

  test("with an issuer takes the defaults for the rest", () => {
    expect(loadConfig(env).oidc).toEqual({
      issuer: "https://login.example/tenant/v2.0",
      clientId: "willy-client",
      clientSecret: "client-secret",
      name: "SSO",
      allowedDomains: [],
      groupsClaim: "groups",
      allowedGroups: [],
      trustEmail: false,
    });
  });

  test("lists are trimmed with empties dropped, and domains lower-cased", () => {
    const config = loadConfig({
      ...env,
      WILLY_OIDC_NAME: "Acme",
      WILLY_OIDC_ALLOWED_DOMAINS: " Acme.Example, ,other.example ",
      WILLY_OIDC_GROUPS_CLAIM: "roles",
      WILLY_OIDC_ALLOWED_GROUPS: "sales, Team-A ,",
      WILLY_OIDC_TRUST_EMAIL: "1",
      WILLY_PASSWORD_LOGIN: "0",
    });
    expect(config.oidc).toMatchObject({
      name: "Acme",
      allowedDomains: ["acme.example", "other.example"],
      groupsClaim: "roles",
      allowedGroups: ["sales", "Team-A"],
      trustEmail: true,
    });
    expect(config.passwordLogin).toBe(false);
  });

  test("refuses to start with a setting that cannot work", () => {
    const cases: [Record<string, string>, string][] = [
      [{ WILLY_PASSWORD_LOGIN: "0" }, "WILLY_PASSWORD_LOGIN"],
      [{ ...env, WILLY_OIDC_CLIENT_ID: "" }, "WILLY_OIDC_CLIENT_ID"],
      [{ ...env, WILLY_OIDC_CLIENT_SECRET: "" }, "WILLY_OIDC_CLIENT_SECRET"],
      [{ ...env, WILLY_OIDC_ISSUER: "login.example" }, "WILLY_OIDC_ISSUER"],
      [{ ...env, WILLY_OIDC_ISSUER: "http://login.example/tenant" }, "WILLY_OIDC_ISSUER"],
      [{ ...env, WILLY_PASSWORD_LOGIN: "false" }, "WILLY_PASSWORD_LOGIN"],
      [{ ...env, WILLY_PASSWORD_LOGIN: "off" }, "WILLY_PASSWORD_LOGIN"],
    ];
    for (const [given, named] of cases) expect(() => loadConfig(given)).toThrow(named);
  });
});
