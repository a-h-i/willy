import { encodeUser, fmtCreds, type User } from "@nats-io/jwt";
import { createUser } from "@nats-io/nkeys";

const BROWSER_JWT_SECONDS = 86_400;
const DAY_SECONDS = 86_400;

export type ServiceRole = "publisher" | "background";

const BROWSER_MAX_SUBSCRIPTIONS = 100;
const CONSUMER_MAX_SUBSCRIPTIONS = 100;
const UNLIMITED = { subs: -1, data: -1, payload: -1 };

const SERVICE_PERMISSIONS: Record<ServiceRole, Partial<User>> = {
  publisher: {
    ...UNLIMITED,
    pub: { allow: ["refresh.>", "willy.resync", "broadcast.>"] },
    sub: { deny: [">"] },
  },
  background: {
    ...UNLIMITED,
    pub: {
      allow: [
        "willy.>",
        "$JS.API.INFO",
        "$JS.API.STREAM.CREATE.REFRESH",
        "$JS.API.STREAM.INFO.REFRESH",
        "$JS.API.CONSUMER.CREATE.REFRESH.>",
        "$JS.API.CONSUMER.INFO.REFRESH.>",
        "$JS.API.CONSUMER.DELETE.REFRESH.>",
        "$JS.API.CONSUMER.MSG.NEXT.REFRESH.>",
        "$JS.ACK.REFRESH.>",
      ],
    },
    sub: { allow: ["_INBOX.>"] },
  },
};

/** A 24-hour bearer JWT for one user's browser tab: WebSocket only, subscribe to `willy.>`, publish nothing. */
export async function mintBrowserJwt(
  signingSeed: string,
  account: string,
  userId: string,
  now: Date,
): Promise<{ jwt: string; expiresAt: Date }> {
  const exp = Math.floor(now.getTime() / 1000) + BROWSER_JWT_SECONDS;
  const jwt = await encodeUser(
    userId,
    createUser(),
    account,
    {
      bearer_token: true,
      subs: BROWSER_MAX_SUBSCRIPTIONS,
      data: -1,
      payload: -1,
      sub: { allow: ["willy.>"] },
      pub: { deny: [">"] },
      allowed_connection_types: ["WEBSOCKET"],
    },
    { signer: signingSeed, exp },
  );
  return { jwt, expiresAt: new Date(exp * 1000) };
}

/** A service's own credentials: a fresh in-memory user key and its non-bearer JWT without expiry. */
export async function mintServiceCreds(
  signingSeed: string,
  account: string,
  role: ServiceRole,
): Promise<{ jwt: string; seed: Uint8Array }> {
  const user = createUser();
  const jwt = await encodeUser(`willy-${role}`, user, account, SERVICE_PERMISSIONS[role], {
    signer: signingSeed,
  });
  return { jwt, seed: user.getSeed() };
}

/** A minted consumer: its creds file, user name, public key and expiry. */
export interface ConsumerCreds {
  creds: string;
  name: string;
  publicKey: string;
  expiresAt: Date;
}

/** Creds for an outside consumer named `willy-consumer[-name]`: up to 100 subscriptions to `broadcast.>`, publish nothing, over standard or WebSocket connections, expiring `days` after `now`. */
export async function mintConsumerCreds(
  signingSeed: string,
  account: string,
  opts: { days: number; name?: string; now: Date },
): Promise<ConsumerCreds> {
  const user = createUser();
  const exp = Math.floor(opts.now.getTime() / 1000) + opts.days * DAY_SECONDS;
  const name = opts.name ? `willy-consumer-${opts.name}` : "willy-consumer";
  const jwt = await encodeUser(
    name,
    user,
    account,
    {
      subs: CONSUMER_MAX_SUBSCRIPTIONS,
      data: -1,
      payload: -1,
      sub: { allow: ["broadcast.>"] },
      pub: { deny: [">"] },
      allowed_connection_types: ["STANDARD", "WEBSOCKET"],
    },
    { signer: signingSeed, exp },
  );
  return {
    creds: new TextDecoder().decode(fmtCreds(jwt, user)),
    name,
    publicKey: user.getPublicKey(),
    expiresAt: new Date(exp * 1000),
  };
}
