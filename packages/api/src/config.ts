import { version } from "../package.json";
import type { StorageConfig } from "./storage/store";

const DEFAULT_WEB_ORIGIN = "http://127.0.0.1:5173";

export interface Config {
  databaseUrl: string;
  host: string;
  port: number;
  logLevel: string;
  logPretty: boolean;
  metrics: boolean;
  webOrigin: string;
  storage: StorageConfig | null;
  nats: NatsConfig | null;
  oidc: OidcConfig | null;
  passwordLogin: boolean;
}

/** The OIDC provider people sign in with, and who among its accounts may. */
export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  name: string;
  allowedDomains: string[];
  groupsClaim: string;
  allowedGroups: string[];
  trustEmail: boolean;
}

/** Where NATS listens and the `willy` account's signing seed and public key. */
export interface NatsConfig {
  url: string;
  wsUrl: string;
  signingSeed: string;
  account: string;
}

type Env = Record<string, string | undefined>;

export function loadConfig(env: Env = process.env): Config {
  return {
    databaseUrl: env.DATABASE_URL ?? "postgres://willy:willy@localhost:55433/willy",
    host: env.WILLY_HOST ?? "127.0.0.1",
    port: Number(env.WILLY_PORT ?? 8787),
    logLevel: env.WILLY_LOG_LEVEL || "info",
    logPretty: env.WILLY_LOG_FORMAT === "pretty",
    metrics: env.WILLY_METRICS === "1",
    webOrigin: webOrigin(env),
    storage: storageConfig(env),
    nats: natsConfig(env),
    ...signInConfig(env),
  };
}

const list = (value: string | undefined): string[] =>
  (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");

/** OIDC, or null without an issuer, and whether password sign-in is on; throws on a setting that cannot work. */
function signInConfig(env: Env): { oidc: OidcConfig | null; passwordLogin: boolean } {
  const passwordSetting = env.WILLY_PASSWORD_LOGIN || "1";
  if (passwordSetting !== "0" && passwordSetting !== "1") {
    throw new Error(`WILLY_PASSWORD_LOGIN must be 0 or 1: ${passwordSetting}`);
  }
  const passwordLogin = passwordSetting === "1";
  const issuer = env.WILLY_OIDC_ISSUER;
  if (!issuer) {
    if (!passwordLogin) throw new Error("WILLY_PASSWORD_LOGIN=0 needs WILLY_OIDC_ISSUER");
    return { oidc: null, passwordLogin };
  }
  if (URL.parse(issuer)?.protocol !== "https:") {
    throw new Error(`WILLY_OIDC_ISSUER must be an https URL: ${issuer}`);
  }
  const clientId = env.WILLY_OIDC_CLIENT_ID;
  const clientSecret = env.WILLY_OIDC_CLIENT_SECRET;
  if (!clientId) throw new Error("WILLY_OIDC_ISSUER needs WILLY_OIDC_CLIENT_ID");
  if (!clientSecret) throw new Error("WILLY_OIDC_ISSUER needs WILLY_OIDC_CLIENT_SECRET");
  return {
    oidc: {
      issuer,
      clientId,
      clientSecret,
      name: env.WILLY_OIDC_NAME || "SSO",
      allowedDomains: list(env.WILLY_OIDC_ALLOWED_DOMAINS).map((d) => d.toLowerCase()),
      groupsClaim: env.WILLY_OIDC_GROUPS_CLAIM || "groups",
      allowedGroups: list(env.WILLY_OIDC_ALLOWED_GROUPS),
      trustEmail: env.WILLY_OIDC_TRUST_EMAIL === "1",
    },
    passwordLogin,
  };
}

/** The API's build version: `WILLY_BUILD_VERSION`, else the package version. */
export function buildVersion(env: Env = process.env): string {
  return env.WILLY_BUILD_VERSION || version;
}

/** The object store, or null unless its endpoint, bucket and both keys are set. */
function storageConfig(env: Env): StorageConfig | null {
  const endpoint = env.WILLY_S3_ENDPOINT;
  const bucket = env.WILLY_S3_BUCKET;
  const accessKeyId = env.WILLY_S3_ACCESS_KEY_ID;
  const secretAccessKey = env.WILLY_S3_SECRET_ACCESS_KEY;
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return null;
  return {
    endpoint,
    internalEndpoint: env.WILLY_S3_INTERNAL_ENDPOINT || endpoint,
    region: env.WILLY_S3_REGION || "garage",
    bucket,
    accessKeyId,
    secretAccessKey,
    virtualHosted: env.WILLY_S3_VIRTUAL_HOSTED === "1",
  };
}

/** NATS, or null unless its URLs, signing seed and account are all set. */
function natsConfig(env: Env): NatsConfig | null {
  const url = env.WILLY_NATS_URL;
  const wsUrl = env.WILLY_NATS_WS_URL;
  const signingSeed = env.WILLY_NATS_SIGNING_SEED;
  const account = env.WILLY_NATS_ACCOUNT;
  if (!url || !wsUrl || !signingSeed || !account) return null;
  return { url, wsUrl, signingSeed, account };
}

/** The dashboard's origin, which CORS allows and the setup link names; throws when it is not a bare http(s) origin. */
export function webOrigin(env: Env = process.env): string {
  const value = env.WILLY_WEB_ORIGIN ?? DEFAULT_WEB_ORIGIN;
  const url = URL.parse(value);
  const bare = url?.pathname === "/" && url.search === "" && url.hash === "" && !url.username;
  if (!url || !bare || (url.protocol !== "http:" && url.protocol !== "https:")) {
    throw new Error(`WILLY_WEB_ORIGIN must be an http(s) origin without a path: ${value}`);
  }
  return url.origin;
}

/** Hosts (`host` for any port, or `host:port`) the dashboard routes answer to. */
export function allowedHosts(env: Env = process.env): string[] {
  const bind = env.WILLY_HOST;
  const wildcard = !bind || bind === "0.0.0.0" || bind === "::";
  const extra = (env.WILLY_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim())
    .filter((h) => h !== "");
  return [
    "127.0.0.1",
    "localhost",
    "[::1]",
    ...(wildcard ? [] : [bind.includes(":") && !bind.startsWith("[") ? `[${bind}]` : bind]),
    ...extra,
  ];
}
