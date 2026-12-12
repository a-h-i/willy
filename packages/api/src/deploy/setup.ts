import { chmodSync, writeFileSync } from "node:fs";
import { webOrigin } from "../config";
import {
  accountPublicKey,
  liveCookieName,
  type NatsKeys,
  natsConfig,
  newNatsKeys,
} from "../live/keys";

type Env = Record<string, string | undefined>;

const hex = (bytes: number) =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("hex");

const SEEDS: [keyof NatsKeys, string][] = [
  ["operatorSeed", "WILLY_NATS_OPERATOR_SEED"],
  ["systemAccountSeed", "WILLY_NATS_SYSTEM_SEED"],
  ["accountSeed", "WILLY_NATS_ACCOUNT_SEED"],
  ["signingSeed", "WILLY_NATS_SIGNING_SEED"],
];

/** Fresh NATS seeds and the `willy` account's public key, by their environment names. */
export function natsSecrets(): Record<string, string> {
  const keys = newNatsKeys();
  return {
    ...Object.fromEntries(SEEDS.map(([key, name]) => [name, keys[key]])),
    WILLY_NATS_ACCOUNT: accountPublicKey(keys),
  };
}

/** A fresh `.env` text holding every secret of the container stack. */
export function deployEnv(): string {
  const lines = [
    "# willy container secrets; keep this file private (chmod 600)",
    `WILLY_DB_PASSWORD=${hex(24)}`,
    `WILLY_S3_RPC_SECRET=${hex(32)}`,
    `WILLY_S3_ADMIN_TOKEN=${hex(24)}`,
    `WILLY_S3_ACCESS_KEY_ID=GK${hex(12)}`,
    `WILLY_S3_SECRET_ACCESS_KEY=${hex(32)}`,
    ...Object.entries(natsSecrets()).map(([name, value]) => `${name}=${value}`),
  ];
  return `${lines.join("\n")}\n`;
}

/** Writes NATS's config for the seeds in `env` and its `WILLY_WEB_ORIGIN` to `file` (mode 0644). */
export async function writeNatsConf(file: string, env: Env): Promise<void> {
  const keys = {} as NatsKeys;
  for (const [key, name] of SEEDS) {
    const seed = env[name]?.trim();
    if (!seed) throw new Error(`${name} is required`);
    keys[key] = seed;
  }
  const origin = webOrigin(env);
  const text = await natsConfig(keys, { webOrigin: origin, cookieName: liveCookieName(origin) });
  writeFileSync(file, text, { mode: 0o644 });
  chmodSync(file, 0o644);
}
