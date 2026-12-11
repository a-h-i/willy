import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { decode, parseCreds, type User } from "@nats-io/jwt";
import { accountPublicKey, newNatsKeys } from "../src/live/keys";

const script = join(import.meta.dir, "../src/cli/nats-consumer-creds.ts");
const keys = newNatsKeys();
const account = accountPublicKey(keys);
const natsEnv = {
  WILLY_NATS_URL: "nats://127.0.0.1:4222",
  WILLY_NATS_WS_URL: "ws://127.0.0.1:8080",
  WILLY_NATS_SIGNING_SEED: keys.signingSeed,
  WILLY_NATS_ACCOUNT: account,
};

async function run(args: string[], env: Record<string, string> = natsEnv) {
  const proc = Bun.spawn(["bun", script, "--", ...args], {
    env: { PATH: process.env.PATH ?? "", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { out, err, code };
}

const claimsOf = async (creds: string) =>
  decode<User>((await parseCreds(new TextEncoder().encode(creds))).jwt);

describe("nats:consumer-creds", () => {
  test("prints a creds file for a user that may subscribe to broadcast.> only, over standard and WebSocket connections, expiring after --days", async () => {
    const before = Math.floor(Date.now() / 1000);
    const { out, code } = await run(["--days", "30"]);
    const after = Math.floor(Date.now() / 1000);

    expect(code).toBe(0);
    const claims = await claimsOf(out);
    expect(claims.nats.issuer_account).toBe(account);
    expect(claims.nats.sub).toEqual({ allow: ["broadcast.>"] });
    expect(claims.nats.pub).toEqual({ deny: [">"] });
    expect(claims.nats.subs).toBe(100);
    expect(claims.nats.allowed_connection_types).toEqual(["STANDARD", "WEBSOCKET"]);
    expect(claims.nats.bearer_token).toBeFalsy();
    expect(claims.exp).toBeGreaterThanOrEqual(before + 30 * 86_400);
    expect(claims.exp).toBeLessThanOrEqual(after + 30 * 86_400);
  });

  test("names the user after --name and prints its public key, name and expiry to stderr only", async () => {
    const { out, err, code } = await run(["--name", "crm-sync", "--days", "30"]);

    expect(code).toBe(0);
    const claims = await claimsOf(out);
    expect(claims.name).toBe("willy-consumer-crm-sync");
    expect(err).toContain(claims.sub);
    expect(err).toContain("willy-consumer-crm-sync");
    expect(err).toContain(new Date((claims.exp ?? 0) * 1000).toISOString());
    expect(out).not.toContain(claims.sub);
  });

  test("without --name the user is willy-consumer", async () => {
    const { out, code } = await run([]);

    expect(code).toBe(0);
    expect((await claimsOf(out)).name).toBe("willy-consumer");
  });

  test("without --days the creds expire after 365 days", async () => {
    const before = Math.floor(Date.now() / 1000);
    const { out, code } = await run([]);

    expect(code).toBe(0);
    expect((await claimsOf(out)).exp).toBeGreaterThanOrEqual(before + 365 * 86_400);
    expect((await claimsOf(out)).exp).toBeLessThan(before + 366 * 86_400);
  });

  test("refuses --days that is not a whole number from 1 to 3650, a --name that is not 1 to 40 of a-z, 0-9, _ and -, a repeated flag, any other argument, and a missing NATS config, with exit 1", async () => {
    const refusals = [
      ...["0", "3651", "1.5", "x"].map((days) => ["--days", days]),
      ["--days"],
      ["--days=30"],
      ["--day", "30"],
      ["30"],
      ["--days", "30", "extra"],
      ["--days", "30", "--days", "40"],
      ["--name"],
      ["--name", "Bad Name"],
      ["--name", "a".repeat(41)],
      ["--name", "a", "--name", "b"],
    ];
    for (const args of refusals) {
      const refused = await run(args);
      expect(refused.code).toBe(1);
      expect(refused.out).toBe("");
      expect(refused.err).toContain("--days");
      expect(refused.err).toContain("--name");
    }
    const unconfigured = await run([], {});
    expect(unconfigured.code).toBe(1);
    expect(unconfigured.out).toBe("");
    expect(unconfigured.err).toContain("WILLY_NATS_");
  });
});
