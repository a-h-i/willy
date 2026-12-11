import { describe, expect, test } from "bun:test";
import { decode, type User } from "@nats-io/jwt";
import { fromSeed } from "@nats-io/nkeys";
import { mintBrowserJwt, mintServiceCreds } from "../src/live/jwt";
import { accountPublicKey, newNatsKeys } from "../src/live/keys";

const keys = newNatsKeys();
const account = accountPublicKey(keys);
const signingPublic = fromSeed(new TextEncoder().encode(keys.signingSeed)).getPublicKey();

describe("browser JWT", () => {
  test("a browser JWT is bearer, expires in 24 hours, may subscribe to willy.> and publish nothing, is websocket-only and names the user", async () => {
    const now = new Date("2026-12-03T10:00:00.400Z");
    const { jwt, expiresAt } = await mintBrowserJwt(keys.signingSeed, account, "user-1", now);
    const claims = decode<User>(jwt);

    expect(claims.name).toBe("user-1");
    expect(claims.iss).toBe(signingPublic);
    expect(claims.nats.issuer_account).toBe(account);
    expect(claims.nats.bearer_token).toBe(true);
    expect(claims.nats.subs).toBe(100);
    expect(claims.exp).toBe(Math.floor(now.getTime() / 1000) + 86_400);
    expect(expiresAt.getTime()).toBe((claims.exp as number) * 1000);
    expect(claims.nats.sub).toEqual({ allow: ["willy.>"] });
    expect(claims.nats.pub).toEqual({ deny: [">"] });
    expect(claims.nats.allowed_connection_types).toEqual(["WEBSOCKET"]);
  });
});

describe("service credentials", () => {
  test("a publisher's credentials may publish refresh.>, willy.resync and broadcast.> only", async () => {
    const { jwt, seed } = await mintServiceCreds(keys.signingSeed, account, "publisher");
    const claims = decode<User>(jwt);

    expect(claims.nats.pub).toEqual({ allow: ["refresh.>", "willy.resync", "broadcast.>"] });
    expect(claims.nats.sub).toEqual({ deny: [">"] });
    expect(claims.nats.bearer_token).toBeFalsy();
    expect(claims.exp).toBeUndefined();
    expect(claims.nats.issuer_account).toBe(account);
    expect(claims.sub).toBe(fromSeed(seed).getPublicKey());
  });

  test("the background's credentials may publish willy.> and the REFRESH stream's JetStream API and subscribe to inboxes", async () => {
    const { jwt, seed } = await mintServiceCreds(keys.signingSeed, account, "background");
    const claims = decode<User>(jwt);

    expect(claims.nats.pub).toEqual({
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
    });
    expect(claims.nats.sub).toEqual({ allow: ["_INBOX.>"] });
    expect(claims.nats.bearer_token).toBeFalsy();
    expect(claims.exp).toBeUndefined();
    expect(claims.sub).toBe(fromSeed(seed).getPublicKey());
  });
});
