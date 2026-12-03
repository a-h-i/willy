import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareNats } from "../../../scripts/nats";
import { accountPublicKey, liveCookieName } from "../src/live/keys";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "willy-nats-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const envFile = () => join(root, ".env.local");
const conf = () => readFileSync(join(root, "nats/nats.conf"), "utf8");
const mode = (path: string) => statSync(path).mode & 0o777;

describe("nats:up files", () => {
  test("keys are made once and kept on a second run", async () => {
    const { keys: first } = await prepareNats(root, { force: false, env: {} });
    const { keys: second } = await prepareNats(root, { force: false, env: {} });

    expect(second).toEqual(first);
    for (const name of ["operator", "system", "account", "signing"]) {
      expect(mode(join(root, `nats/keys/${name}.nk`))).toBe(0o600);
    }
  });

  test("--force makes new keys", async () => {
    const { keys: first } = await prepareNats(root, { force: false, env: {} });
    const { keys: forced } = await prepareNats(root, { force: true, env: {} });

    expect(forced.operatorSeed).not.toBe(first.operatorSeed);
    expect(forced.systemAccountSeed).not.toBe(first.systemAccountSeed);
    expect(forced.accountSeed).not.toBe(first.accountSeed);
    expect(forced.signingSeed).not.toBe(first.signingSeed);
    const env = readFileSync(envFile(), "utf8");
    expect(env).toContain(`WILLY_NATS_SIGNING_SEED=${forced.signingSeed}\n`);
    expect(env).toContain(`WILLY_NATS_ACCOUNT=${accountPublicKey(forced)}\n`);
    expect(env).not.toContain(first.signingSeed);
  });

  test("the env file gains only the missing NATS lines and stays 0600", async () => {
    writeFileSync(envFile(), "WILLY_S3_BUCKET=willy\nWILLY_NATS_URL=nats://10.0.0.5:4222\n", {
      mode: 0o600,
    });

    const { keys } = await prepareNats(root, {
      force: false,
      env: { WILLY_NATS_PORT: "60001", WILLY_NATS_WS_PORT: "60002" },
    });

    expect(readFileSync(envFile(), "utf8")).toBe(
      [
        "WILLY_S3_BUCKET=willy",
        "WILLY_NATS_URL=nats://10.0.0.5:4222",
        "WILLY_NATS_WS_URL=ws://127.0.0.1:60002",
        `WILLY_NATS_SIGNING_SEED=${keys.signingSeed}`,
        `WILLY_NATS_ACCOUNT=${accountPublicKey(keys)}`,
        "",
      ].join("\n"),
    );
    expect(mode(envFile())).toBe(0o600);

    await prepareNats(root, { force: false, env: {} });
    expect(readFileSync(envFile(), "utf8").match(/^WILLY_NATS_/gm)).toHaveLength(4);
    expect(mode(envFile())).toBe(0o600);
  });

  test("the config allows only the web origin", async () => {
    await prepareNats(root, { force: false, env: { WILLY_WEB_ORIGIN: "https://willy.example" } });

    expect(conf().match(/allowed_origins: .*/g)).toEqual([
      'allowed_origins: ["https://willy.example"]',
    ]);
  });

  test("the config's jwt_cookie equals the cookie name the token route sets, for an http and an https web origin", async () => {
    for (const [origin, cookie] of [
      ["http://127.0.0.1:5173", "willy_nats"],
      ["https://willy.example", "__Host-willy_nats"],
    ] as const) {
      await prepareNats(root, { force: false, env: { WILLY_WEB_ORIGIN: origin } });

      expect(liveCookieName(origin)).toBe(cookie);
      expect(conf().match(/jwt_cookie: .*/g)).toEqual([`jwt_cookie: "${cookie}"`]);
    }
  });

  test("a rerun with the same keys and origin keeps the config; a new origin or --force rewrites it", async () => {
    const env = { WILLY_WEB_ORIGIN: "http://127.0.0.1:5173" };
    expect((await prepareNats(root, { force: false, env })).configChanged).toBe(true);
    const written = conf();

    expect((await prepareNats(root, { force: false, env })).configChanged).toBe(false);
    expect(conf()).toBe(written);

    const moved = { WILLY_WEB_ORIGIN: "http://localhost:5173" };
    expect((await prepareNats(root, { force: false, env: moved })).configChanged).toBe(true);
    expect(conf()).toContain('allowed_origins: ["http://localhost:5173"]');

    expect((await prepareNats(root, { force: true, env: moved })).configChanged).toBe(true);
  });

  test("loose modes on existing keys are tightened", async () => {
    await prepareNats(root, { force: false, env: {} });
    chmodSync(join(root, "nats/keys"), 0o755);
    chmodSync(join(root, "nats/keys/signing.nk"), 0o644);

    await prepareNats(root, { force: false, env: {} });

    expect(mode(join(root, "nats/keys"))).toBe(0o700);
    expect(mode(join(root, "nats/keys/signing.nk"))).toBe(0o600);
  });
});
