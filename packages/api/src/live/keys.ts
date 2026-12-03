import { encodeAccount, encodeOperator } from "@nats-io/jwt";
import { createAccount, createOperator, fromSeed, type KeyPair } from "@nats-io/nkeys";

/** The seeds of NATS's operator, its system account, the `willy` account and that account's signing key. */
export interface NatsKeys {
  operatorSeed: string;
  systemAccountSeed: string;
  accountSeed: string;
  signingSeed: string;
}

export type LiveCookieName = "willy_nats" | "__Host-willy_nats";

const decoder = new TextDecoder();
const seedOf = (kp: KeyPair) => decoder.decode(kp.getSeed());
const pair = (seed: string) => fromSeed(new TextEncoder().encode(seed));

const UNLIMITED = {
  subs: -1,
  data: -1,
  payload: -1,
  imports: -1,
  exports: -1,
  wildcards: true,
  conn: -1,
  leaf: -1,
};
const JETSTREAM_MEMORY_BYTES = 32 * 1024 * 1024;

export function newNatsKeys(): NatsKeys {
  return {
    operatorSeed: seedOf(createOperator()),
    systemAccountSeed: seedOf(createAccount()),
    accountSeed: seedOf(createAccount()),
    signingSeed: seedOf(createAccount()),
  };
}

/** The public key of a seed. */
export const publicKey = (seed: string) => pair(seed).getPublicKey();

/** The `willy` account's public key, which user JWTs signed by its signing key name as their issuer account. */
export const accountPublicKey = (keys: NatsKeys) => pair(keys.accountSeed).getPublicKey();

/** The cookie that carries the browser's NATS JWT; `__Host-` on an https dashboard. */
export const liveCookieName = (webOrigin: string): LiveCookieName =>
  new URL(webOrigin).protocol === "https:" ? "__Host-willy_nats" : "willy_nats";

/** The `nats.conf` text: operator mode with both accounts preloaded, JetStream in memory and a WebSocket listener. */
export async function natsConfig(
  keys: NatsKeys,
  opts: { webOrigin: string; cookieName: LiveCookieName },
): Promise<string> {
  const operator = pair(keys.operatorSeed);
  const system = pair(keys.systemAccountSeed);
  const account = pair(keys.accountSeed);
  const operatorJwt = await encodeOperator("willy", operator, {
    system_account: system.getPublicKey(),
  });
  const systemJwt = await encodeAccount(
    "SYS",
    system,
    { limits: { ...UNLIMITED, disallow_bearer: true } },
    { signer: operator },
  );
  const accountJwt = await encodeAccount(
    "willy",
    account,
    {
      limits: {
        ...UNLIMITED,
        disallow_bearer: false,
        mem_storage: JETSTREAM_MEMORY_BYTES,
        disk_storage: 0,
        streams: -1,
        consumer: -1,
      },
      signing_keys: [pair(keys.signingSeed).getPublicKey()],
    },
    { signer: operator },
  );
  return `port: 4222
http_port: 8222
operator: ${operatorJwt}
system_account: ${system.getPublicKey()}
resolver: MEMORY
resolver_preload: {
  ${system.getPublicKey()}: ${systemJwt}
  ${account.getPublicKey()}: ${accountJwt}
}
jetstream { store_dir: /data, max_memory_store: 32MB }
websocket {
  port: 8080
  no_tls: true
  compress: true
  allowed_origins: [${JSON.stringify(opts.webOrigin)}]
  jwt_cookie: ${JSON.stringify(opts.cookieName)}
}
`;
}
