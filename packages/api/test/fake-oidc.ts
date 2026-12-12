import { Hono } from "hono";
import type { OidcFetch } from "../src/auth/oidc";

const base64url = (bytes: ArrayBuffer | Uint8Array) =>
  Buffer.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)).toString("base64url");

const encode = (value: object) => base64url(new TextEncoder().encode(JSON.stringify(value)));

interface Grant {
  clientId: string;
  redirectUri: string;
  nonce: string;
  challenge: string;
  claims: Record<string, unknown>;
}

/** An OIDC provider served in-process: discovery, a token endpoint checking PKCE and the redirect URI, and its keys. */
export async function fakeIssuer(issuer: string, client: { id: string; secret: string }) {
  const keys = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = {
    ...(await crypto.subtle.exportKey("jwk", keys.publicKey)),
    kid: "k1",
    alg: "RS256",
    use: "sig",
  };
  const grants = new Map<string, Grant>();
  let failures = { discovery: false, token: false };

  const sign = async (claims: Record<string, unknown>) => {
    const input = `${encode({ alg: "RS256", typ: "JWT", kid: "k1" })}.${encode(claims)}`;
    const signature = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      keys.privateKey,
      new TextEncoder().encode(input),
    );
    return `${input}.${base64url(signature)}`;
  };

  const path = new URL(issuer).pathname.replace(/\/$/, "");
  const app = new Hono();
  app.get(`${path}/.well-known/openid-configuration`, (c) => {
    if (failures.discovery) return c.json({ error: "unavailable" }, 503);
    return c.json({
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      jwks_uri: `${issuer}/jwks`,
      response_types_supported: ["code"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["RS256"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
    });
  });
  app.get(`${path}/jwks`, (c) => c.json({ keys: [jwk] }));
  app.post(`${path}/token`, async (c) => {
    const form = new URLSearchParams(await c.req.text());
    const basic = c.req.header("authorization")?.replace(/^Basic /, "");
    const [basicId, basicSecret] = basic
      ? Buffer.from(basic, "base64").toString().split(":").map(decodeURIComponent)
      : [];
    const clientId = form.get("client_id") ?? basicId;
    const clientSecret = form.get("client_secret") ?? basicSecret;
    const grant = grants.get(form.get("code") ?? "");
    grants.delete(form.get("code") ?? "");
    const verifier = form.get("code_verifier") ?? "";
    const challenge = base64url(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
    );
    if (
      failures.token ||
      !grant ||
      clientId !== client.id ||
      clientSecret !== client.secret ||
      grant.clientId !== client.id ||
      form.get("redirect_uri") !== grant.redirectUri ||
      challenge !== grant.challenge
    ) {
      return c.json({ error: "invalid_grant" }, 400);
    }
    const at = Math.floor(Date.now() / 1000);
    const idToken = await sign({
      iss: issuer,
      aud: client.id,
      iat: at,
      exp: at + 300,
      nonce: grant.nonce,
      ...grant.claims,
    });
    return c.json({
      access_token: "access",
      token_type: "Bearer",
      expires_in: 300,
      id_token: idToken,
    });
  });

  const fetch: OidcFetch = (url, options) =>
    Promise.resolve(
      app.request(url, {
        method: options.method,
        headers: options.headers,
        body: options.body as RequestInit["body"],
      }),
    );

  return {
    fetch,
    /** Signs the user in at the provider: the callback query for the authorization URL willy sent, with `claims` in the ID token. */
    authorize(authorizationUrl: string, claims: { sub: string } & Record<string, unknown>) {
      const url = new URL(authorizationUrl);
      const param = (name: string) => url.searchParams.get(name) ?? "";
      const code = crypto.randomUUID();
      grants.set(code, {
        clientId: param("client_id"),
        redirectUri: param("redirect_uri"),
        nonce: param("nonce"),
        challenge: param("code_challenge"),
        claims,
      });
      return new URLSearchParams({ code, state: param("state") });
    },
    /** Makes discovery or the token endpoint fail until reset. */
    fail(which: Partial<typeof failures>) {
      failures = { ...failures, ...which };
    },
  };
}
