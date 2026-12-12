import * as client from "openid-client";
import type { OidcConfig } from "../config";

export type OidcFetch = client.CustomFetch;

/** The ID token's claims after the library checked its issuer, audience, expiry and nonce. */
export type OidcClaims = client.IDToken;

/** One provider's authorization code flow with PKCE, for one redirect URI. */
export interface OidcClient {
  /** The provider's sign-in URL, and the flow (state, nonce, PKCE verifier) to keep until the callback. */
  start(): Promise<{ url: URL; flow: string }>;
  /** Exchanges the callback's code for the ID token's claims; throws on any mismatch or provider error. */
  finish(query: URLSearchParams, flow: string): Promise<OidcClaims>;
}

/** The OIDC client and the sign-in rules the app runs with. */
export interface AppOidc {
  client: OidcClient;
  rules: OidcConfig;
}

/** Where the provider sends people back: the API's callback behind the dashboard's `/api`. */
export const oidcRedirectUri = (webOrigin: string): string => `${webOrigin}/api/auth/oidc/callback`;

const SCOPE = "openid email profile";

export function oidcClient(config: OidcConfig, redirectUri: string, fetch?: OidcFetch): OidcClient {
  const discover = () =>
    client.discovery(
      new URL(config.issuer),
      config.clientId,
      config.clientSecret,
      undefined,
      fetch ? { [client.customFetch]: fetch } : undefined,
    );

  return {
    async start() {
      const provider = await discover();
      const verifier = client.randomPKCECodeVerifier();
      const state = client.randomState();
      const nonce = client.randomNonce();
      const url = client.buildAuthorizationUrl(provider, {
        redirect_uri: redirectUri,
        scope: SCOPE,
        code_challenge: await client.calculatePKCECodeChallenge(verifier),
        code_challenge_method: "S256",
        state,
        nonce,
      });
      return { url, flow: [state, nonce, verifier].join(".") };
    },

    async finish(query, flow) {
      const [state, nonce, verifier, ...rest] = flow.split(".");
      if (!state || !nonce || !verifier || rest.length > 0) throw new Error("malformed OIDC flow");
      const provider = await discover();
      const currentUrl = new URL(redirectUri);
      currentUrl.search = query.toString();
      const tokens = await client.authorizationCodeGrant(provider, currentUrl, {
        pkceCodeVerifier: verifier,
        expectedState: state,
        expectedNonce: nonce,
        idTokenExpected: true,
      });
      const claims = tokens.claims();
      if (!claims) throw new Error("token response without an ID token");
      return claims;
    },
  };
}
