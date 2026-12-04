import type { Signal } from "./signals";

export const SECURITY_HEADER_KEYS = [
  "hsts",
  "csp",
  "frame",
  "xcto",
  "referrer",
  "permissions",
  "cookies",
] as const;
export type SecurityHeaderKey = (typeof SECURITY_HEADER_KEYS)[number];

export type SecurityHeadersValue = Extract<Signal, { type: "security_headers" }>["value"];

type Judgement = { state: "ok" | "weak" | "missing"; weaknesses: string[] };
const ok = (): Judgement => ({ state: "ok", weaknesses: [] });
const missing = (weaknesses: string[] = []): Judgement => ({ state: "missing", weaknesses });
const weak = (weaknesses: string[]): Judgement => ({ state: "weak", weaknesses });

const WEIGHTS = { hsts: 20, csp: 25, frame: 15, xcto: 15, referrer: 15, permissions: 10 } as const;
const ONE_YEAR = 31536000;

const LEAK_HEADERS =
  `$wsep host-header k-proxy-request liferay-portal oraclecommercecloud-version pega-host powered-by product server
sourcemap teamcity-node-id x-aspnet-version x-aspnetmvc-version x-atmosphere-error x-atmosphere-first-request
x-atmosphere-tracking-id x-b3-parentspanid x-b3-sampled x-b3-spanid x-b3-traceid x-beserver x-backside-transport
x-cf-powered-by x-cms x-calculatedbetarget x-cocoon-version x-content-encoded-by x-datadog-origin x-datadog-parent-id
x-datadog-sampling-priority x-datadog-tags x-datadog-trace-id x-diaginfo x-envoy-attempt-count
x-envoy-external-address x-envoy-internal x-envoy-original-dst-host x-envoy-upstream-service-time x-feserver
x-framework x-generated-by x-generator x-gitlab-meta x-jitsi-release x-joomla-version x-kong-admin-latency
x-kong-client-latency x-kong-proxy-latency x-kong-request-id x-kong-response-latency x-kong-third-party-latency
x-kong-total-latency x-kong-upstream-latency x-kong-upstream-status x-kubernetes-pf-flowschema-ui
x-kubernetes-pf-prioritylevel-uid x-litespeed-cache x-litespeed-purge x-litespeed-tag x-litespeed-vary
x-litespeed-cache-control x-mod-pagespeed x-nextjs-cache x-nextjs-matched-path x-nextjs-page x-nextjs-redirect
x-owa-version x-old-content-length x-oneagent-js-injection x-page-speed x-php-version x-powered-by
x-powered-by-plesk x-powered-cms x-redirect-by x-server-powered-by x-sourcefiles x-sourcemap x-turbo-charged-by
x-tyk-trace-id x-umbraco-version x-varnish-backend x-varnish-server x-woodpecker-version x-dtagentid
x-dthealthcheck x-dtinjectedservlet x-ruxit-js-agent`.split(/\s+/);

const REFERRER_TOKENS = new Set([
  "no-referrer",
  "no-referrer-when-downgrade",
  "origin",
  "origin-when-cross-origin",
  "same-origin",
  "strict-origin",
  "strict-origin-when-cross-origin",
  "unsafe-url",
]);

const tokens = (value: string, separator: string) =>
  value
    .split(separator)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);

function judgeHsts(value: string | undefined, https: boolean): Judgement {
  if (!https) return missing(["hsts:no-https"]);
  if (value === undefined) return missing();
  const maxAge = /max-age\s*=\s*"?(\d+)/i.exec(value);
  const found: string[] = [];
  if (!maxAge || Number(maxAge[1]) < ONE_YEAR) found.push("hsts:short-max-age");
  if (!tokens(value, ";").includes("includesubdomains")) found.push("hsts:no-include-subdomains");
  return found.length > 0 ? weak(found) : ok();
}

type Policy = Map<string, string[]>;

function parsePolicy(text: string): Policy {
  const policy: Policy = new Map();
  for (const directive of tokens(text, ";")) {
    const [name, ...sources] = directive.split(/\s+/);
    if (name && !policy.has(name)) policy.set(name, sources);
  }
  return policy;
}

function policyWeaknesses(policy: Policy): Set<string> {
  const found = new Set<string>();
  const sources = policy.get("script-src") ?? policy.get("default-src") ?? [];
  const hasNonceOrHash = sources.some((s) => /^'(nonce-|sha(256|384|512)-)/.test(s));
  if (sources.includes("'unsafe-inline'") && !hasNonceOrHash) found.add("csp:unsafe-inline");
  if (sources.includes("'unsafe-eval'")) found.add("csp:unsafe-eval");
  if (sources.some((s) => s === "*" || s === "https:" || s === "data:")) found.add("csp:wildcard");
  if (sources.some((s) => s === "http:" || s.startsWith("http://")))
    found.add("csp:insecure-source");
  if (!policy.has("default-src")) found.add("csp:no-default-src");
  if (!policy.has("frame-ancestors")) found.add("csp:no-frame-ancestors");
  return found;
}

function judgeCsp(enforced: Policy[], reportOnly: string | undefined): Judgement {
  if (enforced.length === 0) return reportOnly ? weak(["csp:report-only"]) : missing();
  const [first, ...others] = enforced.map(policyWeaknesses);
  const shared = [...(first ?? [])].filter((w) => others.every((o) => o.has(w)));
  return shared.length > 0 ? weak(shared) : ok();
}

function judgeFrame(xfo: string | undefined, enforced: Policy[]): Judgement {
  const ancestors = enforced.map((p) => p.get("frame-ancestors")).filter((a) => a !== undefined);
  if (ancestors.length > 0) {
    const open = (a: string[]) => a.some((s) => s === "*" || s === "https:" || s === "http:");
    return ancestors.some((a) => !open(a)) ? ok() : weak(["frame:wildcard-ancestors"]);
  }
  const xfoValues = xfo === undefined ? [] : tokens(xfo, ",");
  if (xfoValues.length === 0) return missing();
  return xfoValues.every((v) => v === "deny" || v === "sameorigin")
    ? ok()
    : weak(["frame:invalid-xfo"]);
}

function judgeXcto(value: string | undefined): Judgement {
  const found = tokens(value ?? "", ",");
  if (found.length === 0) return missing();
  return found.every((t) => t === "nosniff") ? ok() : weak(["xcto:invalid"]);
}

function judgeReferrer(value: string | undefined): Judgement {
  const effective = tokens(value ?? "", ",")
    .filter((t) => REFERRER_TOKENS.has(t))
    .pop();
  if (effective === undefined) return missing();
  return effective === "unsafe-url" || effective === "no-referrer-when-downgrade"
    ? weak([`referrer:${effective}`])
    : ok();
}

const SESSION_NAME = /sess|sid|auth|token|jwt/;

function judgeCookies(setCookie: string | undefined): { count: number; weaknesses: string[] } {
  const cookies = (setCookie ?? "").split(/,\s*(?=[^;,=\s]+=)/).filter((c) => c.trim() !== "");
  const found = new Set<string>();
  for (const cookie of cookies) {
    const [pair = "", ...attributes] = cookie.split(";").map((p) => p.trim().toLowerCase());
    const name = pair.split("=")[0] ?? "";
    const secure = attributes.includes("secure");
    if (!secure) found.add("cookie:no-secure");
    if (!secure && attributes.includes("samesite=none")) found.add("cookie:samesite-none-insecure");
    if (SESSION_NAME.test(name) && !/csrf|xsrf/.test(name) && !attributes.includes("httponly")) {
      found.add("cookie:no-httponly");
    }
  }
  return { count: cookies.length, weaknesses: [...found] };
}

/** Judges a response's security headers against the OWASP Secure Headers Project set; `headers` keys are lower-case. */
export function judgeSecurityHeaders(input: {
  host: string;
  https: boolean;
  headers: Record<string, string>;
}): SecurityHeadersValue {
  const headers = Object.fromEntries(
    Object.entries(input.headers).map(([name, value]) => [name.toLowerCase(), value]),
  );
  const enforcedText = headers["content-security-policy"]?.trim();
  const enforced = enforcedText
    ? enforcedText
        .split(",")
        .map(parsePolicy)
        .filter((p) => p.size > 0)
    : [];
  const permissions = headers["permissions-policy"]?.trim();

  const judged: Record<keyof typeof WEIGHTS, Judgement> = {
    hsts: judgeHsts(headers["strict-transport-security"], input.https),
    csp: judgeCsp(enforced, headers["content-security-policy-report-only"]?.trim()),
    frame: judgeFrame(headers["x-frame-options"], enforced),
    xcto: judgeXcto(headers["x-content-type-options"]),
    referrer: judgeReferrer(headers["referrer-policy"]),
    permissions: permissions ? ok() : missing(),
  };
  const cookies = judgeCookies(headers["set-cookie"]);

  const keys = (state: Judgement["state"]) =>
    SECURITY_HEADER_KEYS.filter((key) =>
      key === "cookies"
        ? cookies.weaknesses.length > 0 && state === "weak"
        : judged[key]?.state === state,
    );
  const weaknesses = [
    ...Object.values(judged).flatMap((j) => j.weaknesses),
    ...cookies.weaknesses,
  ].filter((w, i, all) => all.indexOf(w) === i);
  const score = Math.round(
    Object.entries(WEIGHTS).reduce((sum, [key, weight]) => {
      const state = judged[key as keyof typeof WEIGHTS].state;
      return sum + (state === "ok" ? weight : state === "weak" ? weight / 2 : 0);
    }, 0),
  );

  return {
    host: input.host,
    https: input.https,
    score,
    missing: keys("missing"),
    weak: keys("weak"),
    weaknesses,
    cookies: cookies.count,
    leaks: LEAK_HEADERS.filter((name) => /\d+(\.\d+)+/.test(headers[name] ?? "")),
  };
}
