import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deployEnv, writeNatsConf } from "../src/deploy/setup";
import { publicKey } from "../src/live/keys";

const parse = (text: string): Record<string, string> =>
  Object.fromEntries(
    text
      .split("\n")
      .filter((line) => line !== "" && !line.startsWith("#"))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );

describe("deploy env", () => {
  test("holds every secret the stack needs, fresh on each run", () => {
    const first = parse(deployEnv());
    for (const name of [
      "WILLY_DB_PASSWORD",
      "WILLY_S3_RPC_SECRET",
      "WILLY_S3_ADMIN_TOKEN",
      "WILLY_S3_ACCESS_KEY_ID",
      "WILLY_S3_SECRET_ACCESS_KEY",
      "WILLY_NATS_OPERATOR_SEED",
      "WILLY_NATS_SYSTEM_SEED",
      "WILLY_NATS_ACCOUNT_SEED",
      "WILLY_NATS_SIGNING_SEED",
      "WILLY_NATS_ACCOUNT",
    ]) {
      expect(first[name]).toBeTruthy();
    }
    expect(first.WILLY_S3_ACCESS_KEY_ID).toMatch(/^GK[0-9a-f]{24}$/);
    expect(first.WILLY_NATS_ACCOUNT).toBe(publicKey(first.WILLY_NATS_ACCOUNT_SEED as string));
    expect(parse(deployEnv()).WILLY_DB_PASSWORD).not.toBe(first.WILLY_DB_PASSWORD);
  });
});

describe("nats.conf from the environment", () => {
  test("is written readable by NATS, allowing only the web origin", async () => {
    const dir = mkdtempSync(join(tmpdir(), "willy-deploy-"));
    try {
      const env: Record<string, string> = {
        ...parse(deployEnv()),
        WILLY_WEB_ORIGIN: "https://willy.example",
      };
      const file = join(dir, "nats.conf");
      await writeNatsConf(file, env);
      const text = readFileSync(file, "utf8");
      expect(text).toContain(publicKey(env.WILLY_NATS_ACCOUNT_SEED as string));
      expect(text).toContain('allowed_origins: ["https://willy.example"]');
      expect(text).toContain('jwt_cookie: "__Host-willy_nats"');
      expect(statSync(file).mode & 0o777).toBe(0o644);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("is refused when a seed is missing", async () => {
    const env = { ...parse(deployEnv()), WILLY_NATS_SIGNING_SEED: "" };
    await expect(writeNatsConf("/nonexistent/nats.conf", env)).rejects.toThrow(
      "WILLY_NATS_SIGNING_SEED",
    );
  });
});
