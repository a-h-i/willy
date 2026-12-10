import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { judgeSecurityHeaders, type Signal } from "@willy/shared";
import type { TlsWeakness } from "../src/net/tls-probe";
import type { HostDeps } from "../src/plugins/enrich/common";
import { type DnsDeps, enrichDnsWith } from "../src/plugins/enrich/dns";
import type { EolLookup, EolRelease } from "../src/plugins/enrich/eol";
import { enrichHttp, enrichHttpWith } from "../src/plugins/enrich/http";
import {
  enrichSubdomains,
  enrichSubdomainsWith,
  pickHosts,
} from "../src/plugins/enrich/subdomains";
import { STEPS } from "../src/plugins/step-schemas";
import type { ToolRunner } from "../src/tools/ctx";
import { dmarcRecords, dnsx, resolveHosts } from "../src/tools/dnsx";
import { runTool } from "../src/tools/spawn";

const dir = `${import.meta.dir}/fixtures`;
const fixture = (name: string) => Bun.file(`${dir}/tools/${name}`).text();
const signal = new AbortController().signal;
const log = () => {};

/** A runner answering by tool name with canned stdout; records each call. */
function fake(
  outputs: Record<string, string>,
  calls: { cmd: string; args: string[]; stdin?: string }[] = [],
) {
  const run: ToolRunner = async (cmd, args, opts) => {
    calls.push({ cmd, args, stdin: opts.stdin });
    return { stdout: outputs[cmd] ?? "", stderr: "", code: 0 };
  };
  return { run, signal, log };
}

const ofType = <T extends Signal["type"]>(signals: Signal[], type: T) =>
  signals.filter((s): s is Extract<Signal, { type: T }> => s.type === type);

/** The dns step with the DMARC and DNSSEC lookups answering nothing unless a test overrides them. */
const dnsWith = (deps: Partial<DnsDeps> = {}) =>
  enrichDnsWith({ dnssec: async () => undefined, dmarc: async () => undefined, ...deps });

const line = (o: object) => JSON.stringify(o);
const apexLine = (txt: string[]) => line({ host: "acme.example", txt });
const emailAuth = (out: { signals: Signal[] }) => ofType(out.signals, "email_auth");

/** Network modules of the http and subdomains steps, with a TLS probe finding nothing. */
const hostDeps = (over: Partial<HostDeps> = {}): HostDeps => ({
  tlsProbe: async () => [],
  eol: async () => undefined,
  ...over,
});

/** A TLS probe that records the hosts it was asked about and answers `found`. */
function recordingProbe(found: TlsWeakness[] = []) {
  const hosts: string[] = [];
  const tlsProbe = async (host: string) => {
    hosts.push(host);
    return found;
  };
  return { hosts, tlsProbe };
}

const DAY_MS = 86_400_000;

describe("dns", () => {
  test("dnsx output maps to mx, txt vendor and dns host signals", async () => {
    const calls: { cmd: string; args: string[]; stdin?: string }[] = [];
    const ctx = fake({ dnsx: await fixture("dnsx.jsonl") }, calls);
    const out = await dnsWith()({ domain: "acme.example" }, ctx);
    expect(STEPS.enrich_dns.result.safeParse(out).success).toBe(true);
    expect(calls[0]?.stdin).toBe("acme.example\nwww.acme.example\n");

    const values = (type: Signal["type"]) =>
      out.signals.filter((s) => s.type === type).map((s) => s.value);
    expect(values("mx_provider")).toEqual([{ provider: "Google Workspace" }]);
    expect(values("txt_vendor")).toEqual([
      { vendor: "Google Workspace" },
      { vendor: "SendGrid" },
      { vendor: "Google" },
      { vendor: "Atlassian" },
      { vendor: "Stripe" },
    ]);
    expect(values("dns_host")).toEqual([{ provider: "AWS Route 53" }, { provider: "Cloudflare" }]);
    expect(values("cname_target")).toEqual([
      { host: "www.acme.example", target: "cname.vercel-dns.com" },
    ]);
    expect(values("hosting")).toEqual([{ provider: "Vercel", host: "www.acme.example" }]);

    const mx = out.signals.find((s) => s.type === "mx_provider");
    expect(mx).toMatchObject({ step: "dns", url: "https://acme.example", strength: "strong" });
    const spf = ofType(out.signals, "txt_vendor").find((s) => s.value.vendor === "SendGrid");
    expect(spf?.strength).toBe("medium");
    expect(new Date(mx?.observedAt ?? "").toISOString()).toBe(mx?.observedAt as string);
  });

  test("an MX signal carries its record", async () => {
    const out = await dnsWith()(
      { domain: "acme.example" },
      fake({ dnsx: await fixture("dnsx.jsonl") }),
    );
    expect(ofType(out.signals, "mx_provider")[0]?.evidence).toBe("MX 10 aspmx.l.google.com");
    expect(ofType(out.signals, "dns_host")[0]?.evidence).toBe("NS ns1.awsdns-01.example.org");
    expect(ofType(out.signals, "cname_target")[0]?.evidence).toBe(
      "CNAME www.acme.example → cname.vercel-dns.com",
    );
    expect(ofType(out.signals, "hosting")[0]?.evidence).toBe(
      "CNAME www.acme.example → cname.vercel-dns.com",
    );
  });

  test("the apex and www CNAMEs give one hosting signal per host", async () => {
    const lines = [
      { host: "acme.example", cname: ["apex-loadbalancer.netlify.com."] },
      { host: "www.acme.example", cname: ["acme.netlify.app."] },
    ]
      .map((l) => JSON.stringify(l))
      .join("\n");
    const out = await dnsWith()({ domain: "acme.example" }, fake({ dnsx: lines }));
    expect(ofType(out.signals, "hosting").map((s) => s.value)).toEqual([
      { provider: "Netlify", host: "acme.example" },
      { provider: "Netlify", host: "www.acme.example" },
    ]);
  });

  test("MX evidence takes the priority from the all lines", async () => {
    const out = await dnsWith()(
      { domain: "acme.example" },
      fake({ dnsx: await fixture("dnsx.jsonl") }),
    );
    expect(ofType(out.signals, "mx_provider")[0]?.evidence).toBe("MX 10 aspmx.l.google.com");
  });

  test("MX evidence without a priority has no double space", async () => {
    const line = JSON.stringify({ host: "n.example", mx: ["aspmx.l.google.com"] });
    const out = await dnsWith()({ domain: "n.example" }, fake({ dnsx: line }));
    expect(ofType(out.signals, "mx_provider")[0]?.evidence).toBe("MX aspmx.l.google.com");
  });

  test("a TXT vendor signal carries the matched record as evidence", async () => {
    const out = await dnsWith()(
      { domain: "acme.example" },
      fake({ dnsx: await fixture("dnsx.jsonl") }),
    );
    const evidence = (vendor: string) =>
      ofType(out.signals, "txt_vendor").find((s) => s.value.vendor === vendor)?.evidence;
    expect(evidence("Stripe")).toBe("stripe-verification=0f0f0f");
    expect(evidence("SendGrid")).toBe("v=spf1 include:_spf.google.com include:sendgrid.net ~all");
  });

  test("a long TXT record is truncated to 500 characters", async () => {
    const line = JSON.stringify({
      host: "q.example",
      txt: [`stripe-verification=${"a".repeat(600)}`],
    });
    const out = await dnsWith()({ domain: "q.example" }, fake({ dnsx: line }));
    expect(ofType(out.signals, "txt_vendor")[0]?.evidence).toHaveLength(500);
  });

  test("empty tool output gives no signals", async () => {
    expect(await dnsWith()({ domain: "gone.example" }, fake({ dnsx: "" }))).toEqual({
      signals: [],
      addresses: [],
    });
  });

  test("dnsx output gives the apex and www A and AAAA addresses", async () => {
    const calls: { cmd: string; args: string[]; stdin?: string }[] = [];
    const other = JSON.stringify({ host: "mail.acme.example", a: ["192.0.2.99"] });
    const bad = JSON.stringify({
      host: "www.acme.example",
      a: ["not-an-ip"],
      aaaa: ["2001:db8::7"],
    });
    const stdout = `${await fixture("dnsx.jsonl")}${other}\n${bad}\n`;
    const out = await dnsWith()({ domain: "acme.example" }, fake({ dnsx: stdout }, calls));
    expect(calls[0]?.args).toContain("-aaaa");
    expect(out.addresses).toEqual([
      { host: "acme.example", ip: "203.0.113.10" },
      { host: "acme.example", ip: "2001:db8::10" },
      { host: "www.acme.example", ip: "198.51.100.7" },
      { host: "www.acme.example", ip: "2001:db8::7" },
    ]);
  });

  test("quoted and split TXT values are unquoted and joined", async () => {
    const line = JSON.stringify({
      host: "q.example",
      txt: ['"v=spf1 include:servers.mcsv.net " "~all"'],
    });
    const out = await dnsWith()({ domain: "q.example" }, fake({ dnsx: line }));
    expect(ofType(out.signals, "txt_vendor").map((s) => s.value.vendor)).toEqual(["Mailchimp"]);
  });

  test("an SPF include only matches the whole include name", async () => {
    const line = JSON.stringify({
      host: "q.example",
      txt: ["v=spf1 include:sendgrid.net.evil.test ~all"],
    });
    const out = await dnsWith()({ domain: "q.example" }, fake({ dnsx: line }));
    expect(out.signals.filter((s) => s.type !== "email_auth")).toEqual([]);
  });

  test("a null MX record gives no mx signal", async () => {
    const line = JSON.stringify({ host: "n.example", mx: [""], ns: [], txt: [] });
    const out = await dnsWith()({ domain: "n.example" }, fake({ dnsx: line }));
    expect(out.signals.filter((s) => s.type !== "email_auth")).toEqual([]);
  });

  test("DMARC policy and pct and the SPF all qualifier make one email_auth signal", async () => {
    const out = await dnsWith({
      dmarc: async () => ["v=DMARC1; p=quarantine; pct=50; rua=mailto:d@acme.example"],
    })(
      { domain: "acme.example" },
      fake({ dnsx: apexLine(["v=spf1 include:_spf.google.com ~all"]) }),
    );
    expect(emailAuth(out)).toHaveLength(1);
    expect(emailAuth(out)[0]).toMatchObject({
      step: "dns",
      url: "https://acme.example",
      strength: "strong",
      value: { dmarc: "quarantine", dmarcPct: 50, spf: "softfail" },
    });
    expect(STEPS.enrich_dns.result.safeParse(out).success).toBe(true);
  });

  test("pct 100 is left out and -all is hardfail", async () => {
    const out = await dnsWith({ dmarc: async () => ["V=DMARC1; P=Reject; pct=100"] })(
      { domain: "acme.example" },
      fake({ dnsx: apexLine(["V=SPF1 ip4:192.0.2.1 -all"]) }),
    );
    expect(emailAuth(out)[0]?.value).toEqual({ dmarc: "reject", spf: "hardfail" });
  });

  test("an NXDOMAIN or empty DMARC answer and no SPF record are missing", async () => {
    const out = await dnsWith({ dmarc: async () => [] })(
      { domain: "acme.example" },
      fake({ dnsx: line({ host: "acme.example", a: ["192.0.2.1"] }) }),
    );
    expect(emailAuth(out)[0]?.value).toEqual({ dmarc: "missing", spf: "missing" });
  });

  test("a failed DMARC lookup leaves dmarc out", async () => {
    const out = await dnsWith({ dmarc: async () => undefined })(
      { domain: "acme.example" },
      fake({ dnsx: apexLine(["v=spf1 -all"]) }),
    );
    expect(emailAuth(out)[0]?.value).toEqual({ spf: "hardfail" });
  });

  test("two DMARC records or one without a known p= are invalid", async () => {
    const dnsx = apexLine(["v=spf1 -all"]);
    for (const records of [
      ["v=DMARC1; p=none", "v=DMARC1; p=reject"],
      ["v=DMARC1; rua=mailto:d@acme.example"],
      ["v=DMARC1; p=bogus; pct=40"],
    ]) {
      const out = await dnsWith({ dmarc: async () => records })(
        { domain: "acme.example" },
        fake({ dnsx }),
      );
      expect(emailAuth(out)[0]?.value).toEqual({ dmarc: "invalid", spf: "hardfail" });
    }
  });

  test("two SPF records are multiple; +all and a bare all are pass-all; ?all neutral; redirect= without all is redirect; neither is no-all", async () => {
    const spf = async (txt: string[]) => {
      const out = await dnsWith()({ domain: "acme.example" }, fake({ dnsx: apexLine(txt) }));
      return emailAuth(out)[0]?.value.spf;
    };
    expect(await spf(["v=spf1 -all", "v=spf1 ~all"])).toBe("multiple");
    expect(await spf(["v=spf1 +all"])).toBe("pass-all");
    expect(await spf(["v=spf1 all"])).toBe("pass-all");
    expect(await spf(["v=spf1 ?all"])).toBe("neutral");
    expect(await spf(["v=spf1 redirect=_spf.acme.example"])).toBe("redirect");
    expect(await spf(["v=spf1 ip4:192.0.2.1"])).toBe("no-all");
    expect(await spf(["v=spf10 -all", "google-site-verification=x"])).toBe("missing");
  });

  test("no apex answer gives no email_auth", async () => {
    const out = await dnsWith({ dmarc: async () => ["v=DMARC1; p=none"] })(
      { domain: "acme.example" },
      fake({ dnsx: line({ host: "www.acme.example", a: ["192.0.2.1"] }) }),
    );
    expect(emailAuth(out)).toEqual([]);
    const empty = await dnsWith()({ domain: "acme.example" }, fake({ dnsx: "" }));
    expect(emailAuth(empty)).toEqual([]);
  });

  test("a DNSSEC answer becomes a dnssec signal; no answer gives none", async () => {
    const ofDnssec = async (signed: boolean | undefined) => {
      const out = await dnsWith({ dnssec: async () => signed })(
        { domain: "acme.example" },
        fake({ dnsx: "" }),
      );
      return ofType(out.signals, "dnssec");
    };
    const yes = await ofDnssec(true);
    expect(yes.map((s) => s.value)).toEqual([{ signed: true }]);
    expect(yes[0]).toMatchObject({ step: "dns", url: "https://acme.example", strength: "strong" });
    expect((await ofDnssec(false)).map((s) => s.value)).toEqual([{ signed: false }]);
    expect(await ofDnssec(undefined)).toEqual([]);
  });

  test("the DMARC lookup gets the domain and the DNSSEC lookup the job signal", async () => {
    const seen: string[] = [];
    await dnsWith({
      dmarc: async (d) => {
        seen.push(`dmarc ${d}`);
        return undefined;
      },
      dnssec: async (d, s) => {
        seen.push(`dnssec ${d} ${s === signal}`);
        return undefined;
      },
    })({ domain: "Acme.Example" }, fake({ dnsx: "" }));
    expect(seen.sort()).toEqual(["dmarc acme.example", "dnssec acme.example true"]);
  });
});

/** A runner answering the _dmarc call and the main call by their stdin. */
const dmarcRunner = (dmarcOut: string, calls: { args: string[]; stdin?: string }[] = []) => {
  const run: ToolRunner = async (_cmd, args, opts) => {
    calls.push({ args, stdin: opts.stdin });
    return { stdout: opts.stdin?.startsWith("_dmarc.") ? dmarcOut : "", stderr: "", code: 0 };
  };
  return { run, signal, log };
};

describe("dmarcRecords", () => {
  const host = "_dmarc.acme.example";
  /** Answers by call: the `-txt` call gets `txtOut`, the plain call `plainOut`. */
  const byCall = (txtOut: string, plainOut: string, calls: { args: string[] }[] = []) => {
    const run: ToolRunner = async (_cmd, args) => {
      calls.push({ args });
      return { stdout: args.includes("-txt") ? txtOut : plainOut, stderr: "", code: 0 };
    };
    return { run, signal, log };
  };

  test("a TXT answer is returned with no second call", async () => {
    const calls: { args: string[] }[] = [];
    const txt = line({ host, status_code: "NOERROR", txt: ["v=DMARC1; p=none"] });
    expect(await dmarcRecords("acme.example", byCall(txt, "", calls))).toEqual([
      "v=DMARC1; p=none",
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toContain("-txt");
  });

  test("no TXT line and a plain NXDOMAIN is none", async () => {
    const calls: { args: string[] }[] = [];
    const plain = line({ host, status_code: "NXDOMAIN" });
    expect(await dmarcRecords("acme.example", byCall("", plain, calls))).toEqual([]);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.args).not.toContain("-txt");
  });

  test("no TXT line and a plain NOERROR is none", async () => {
    const plain = line({ host, status_code: "NOERROR", a: ["192.0.2.1"] });
    expect(await dmarcRecords("acme.example", byCall("", plain))).toEqual([]);
  });

  test("no answer to either call is unknown", async () => {
    expect(await dmarcRecords("acme.example", byCall("", ""))).toBeUndefined();
    const servfail = line({ host, status_code: "SERVFAIL" });
    expect(await dmarcRecords("acme.example", byCall("", servfail))).toBeUndefined();
  });

  test("a _dmarc CNAME never becomes a cname_target", async () => {
    const cname = line({
      host: "_dmarc.acme.example",
      status_code: "NOERROR",
      cname: ["acme.dmarc-vendor.example."],
      txt: ["v=DMARC1; p=none"],
    });
    const out = await dnsWith({ dmarc: (d, ctx) => dmarcRecords(d, ctx) })(
      { domain: "acme.example" },
      dmarcRunner(cname),
    );
    expect(ofType(out.signals, "cname_target")).toEqual([]);
    expect(emailAuth(out)).toEqual([]);
  });
});

describe("http", () => {
  test("httpx output maps to hosting, cdn, tls and tech signals and final url", async () => {
    const calls: { cmd: string; args: string[]; stdin?: string }[] = [];
    const ctx = fake({ httpx: await fixture("httpx.jsonl") }, calls);
    const out = await enrichHttpWith(hostDeps())({ domain: "acme.example" }, ctx);
    expect(STEPS.enrich_http.result.safeParse(out).success).toBe(true);
    expect(out.finalUrl).toBe("https://app.acme.example/home");
    expect(calls[0]?.args).toContain("-tech-detect");
    expect(calls[0]?.args.join(" ")).toContain("-rl 2");
    expect(calls[0]?.args.join(" ")).toContain("-max-redirects 6");
    expect(calls[0]?.args.join(" ")).toContain("User-Agent: willy/");

    const hosting = ofType(out.signals, "hosting");
    expect(hosting.map((s) => s.value)).toEqual([{ provider: "Vercel", host: "app.acme.example" }]);
    expect(hosting[0]).toMatchObject({
      strength: "strong",
      step: "http",
      url: "https://app.acme.example/home",
    });
    expect(new Set(out.signals.map((s) => s.url))).toEqual(
      new Set(["https://app.acme.example/home"]),
    );
    expect(ofType(out.signals, "cdn").map((s) => s.value)).toEqual([{ provider: "cloudflare" }]);
    expect(ofType(out.signals, "cdn")[0]?.evidence).toBe("cdn: cloudflare");
    expect(ofType(out.signals, "tls_issuer")[0]?.evidence).toBe("TLS issuer: Example Trust");
    expect(ofType(out.signals, "tech").map((s) => s.evidence)).toEqual([
      "httpx tech: Next.js",
      "httpx tech: React",
      "httpx tech: Nginx:1.24.0",
    ]);
    expect(ofType(out.signals, "tls_issuer").map((s) => s.value)).toEqual([
      { issuer: "Example Trust" },
    ]);
    expect(ofType(out.signals, "tech").map((s) => s.value)).toEqual([
      { name: "Next.js" },
      { name: "React" },
      { name: "Nginx", version: "1.24.0" },
    ]);
  });

  test("home page hosting carries the host that answered", async () => {
    const line = JSON.stringify({
      url: "https://acme.example",
      final_url: "https://www.acme.example/",
      header: { x_vercel_id: "fra1::abcde-1" },
    });
    const out = await enrichHttpWith(hostDeps())({ domain: "acme.example" }, fake({ httpx: line }));
    expect(ofType(out.signals, "hosting").map((s) => s.value)).toEqual([
      { provider: "Vercel", host: "www.acme.example" },
    ]);
  });

  test("a home page redirecting to a third-party host gives no hosting signal", async () => {
    const line = JSON.stringify({
      url: "https://acme.example",
      final_url: "https://acme.notion.site/",
      header: { x_vercel_id: "fra1::abcde-1" },
    });
    const out = await enrichHttpWith(hostDeps())({ domain: "acme.example" }, fake({ httpx: line }));
    expect(ofType(out.signals, "hosting")).toEqual([]);
  });

  test("a hosting header signal carries the header line", async () => {
    const out = await enrichHttpWith(hostDeps())(
      { domain: "acme.example" },
      fake({ httpx: await fixture("httpx.jsonl") }),
    );
    expect(ofType(out.signals, "hosting")[0]?.evidence).toBe("x-vercel-id: fra1::abcde-1");
  });

  test("an http-only site is probed by bare host and reports its http url with ip-owner hosting", async () => {
    const calls: { cmd: string; args: string[]; stdin?: string }[] = [];
    const ctx = fake({ httpx: await fixture("httpx-http-only.jsonl") }, calls);
    const out = await enrichHttpWith(hostDeps())({ domain: "Plain.example" }, ctx);
    expect(calls[0]?.stdin).toBe("plain.example\n");
    expect(out.finalUrl).toBe("http://plain.example");
    expect(ofType(out.signals, "hosting")).toMatchObject([
      { value: { provider: "AWS" }, evidence: "ip-owner aws", strength: "medium" },
    ]);
    expect(ofType(out.signals, "cdn")).toEqual([]);
  });

  test("an unreachable site gives no signals and no final url", async () => {
    const failed = JSON.stringify({ url: "https://down.example", failed: true });
    const out = await enrichHttpWith(hostDeps())(
      { domain: "down.example" },
      fake({ httpx: failed }),
    );
    expect(out).toEqual({ signals: [], finalUrl: null });
  });

  const HOME_HEADERS = {
    strict_transport_security: "max-age=31536000; includeSubDomains",
    x_frame_options: "DENY",
    x_content_type_options: "nosniff",
    set_cookie: ["sid=abc; Path=/; Secure; HttpOnly; SameSite=Lax", "theme=dark; Path=/"],
    server: "nginx",
  };
  const certFor = (days: number) => ({
    issuer_org: ["Example Trust"],
    tls_version: "tls13",
    not_after: new Date(Date.now() + days * DAY_MS + 3_600_000).toISOString(),
  });
  const homeLine = (over: object = {}) =>
    JSON.stringify({
      url: "https://acme.example",
      final_url: "https://acme.example/",
      status_code: 200,
      header: HOME_HEADERS,
      tls: certFor(41),
      ...over,
    });

  test("the home page gives security_headers and tls_host for its answering host", async () => {
    const probe = recordingProbe(["tls:legacy-1.1"]);
    const tls = certFor(41);
    const out = await enrichHttpWith(hostDeps({ tlsProbe: probe.tlsProbe }))(
      { domain: "acme.example" },
      fake({ httpx: homeLine({ tls }) }),
    );
    expect(STEPS.enrich_http.result.safeParse(out).success).toBe(true);
    const headers = ofType(out.signals, "security_headers");
    expect(headers.map((s) => s.value)).toEqual([
      judgeSecurityHeaders({
        host: "acme.example",
        https: true,
        headers: {
          "strict-transport-security": "max-age=31536000; includeSubDomains",
          "x-frame-options": "DENY",
          "x-content-type-options": "nosniff",
          "set-cookie": "sid=abc; Path=/; Secure; HttpOnly; SameSite=Lax, theme=dark; Path=/",
          server: "nginx",
        },
      }),
    ]);
    expect(headers[0]?.value.cookies).toBe(2);
    expect(headers[0]).toMatchObject({
      step: "http",
      strength: "strong",
      url: "https://acme.example/",
    });
    const hosts = ofType(out.signals, "tls_host");
    expect(hosts.map((s) => s.value)).toEqual([
      {
        host: "acme.example",
        protocol: "tls1.3",
        notAfter: tls.not_after,
        daysLeft: 41,
        weaknesses: ["tls:legacy-1.1"],
      },
    ]);
    expect(hosts[0]).toMatchObject({
      step: "http",
      strength: "strong",
      url: "https://acme.example/",
    });
    expect(probe.hosts).toEqual(["acme.example"]);
  });

  test("httpx's joined Set-Cookie string with Expires dates counts each cookie", async () => {
    const setCookie =
      "sid=abc; Expires=Thu, 01 Jan 2027 00:00:00 GMT; Path=/; Secure; HttpOnly, theme=dark; Expires=Fri, 02 Jan 2027 00:00:00 GMT; Path=/";
    const out = await enrichHttpWith(hostDeps())(
      { domain: "acme.example" },
      fake({ httpx: homeLine({ header: { ...HOME_HEADERS, set_cookie: setCookie } }) }),
    );
    const value = ofType(out.signals, "security_headers")[0]?.value;
    expect(value?.cookies).toBe(2);
    expect(value?.weaknesses).toContain("cookie:no-secure");
    expect(value?.weaknesses).not.toContain("cookie:no-httponly");
    expect(value?.weak).toContain("cookies");
  });

  test("a 401 is judged; 403, 429 and 503 answers and a line without header give no security_headers", async () => {
    const run = (line: string) =>
      enrichHttpWith(hostDeps())({ domain: "acme.example" }, fake({ httpx: line }));
    expect(
      ofType((await run(homeLine({ status_code: 401 }))).signals, "security_headers"),
    ).toHaveLength(1);
    for (const status of [403, 429, 503]) {
      const out = await run(homeLine({ status_code: status }));
      expect(ofType(out.signals, "security_headers")).toEqual([]);
      expect(ofType(out.signals, "tls_host")).toHaveLength(1);
    }
    const bare = await run(homeLine({ header: undefined }));
    expect(ofType(bare.signals, "security_headers")).toEqual([]);
    expect(ofType(bare.signals, "tls_host")).toHaveLength(1);
  });

  test("an expired certificate has negative daysLeft", async () => {
    const out = await enrichHttpWith(hostDeps())(
      { domain: "acme.example" },
      fake({ httpx: homeLine({ tls: certFor(-3) }) }),
    );
    expect(ofType(out.signals, "tls_host")[0]?.value.daysLeft).toBe(-3);
  });

  test("an unparsable or missing not_after leaves notAfter and daysLeft out and keeps the step's signals", async () => {
    for (const tls of [
      { tls_version: "tls13" },
      { tls_version: "tls13", not_after: "not a date" },
    ]) {
      const out = await enrichHttpWith(hostDeps({ tlsProbe: async () => ["tls:3des"] }))(
        { domain: "acme.example" },
        fake({
          httpx: homeLine({
            tls,
            header: { ...HOME_HEADERS, x_vercel_id: "fra1::a" },
            tech: ["Nginx:1.24.0"],
          }),
        }),
      );
      expect(STEPS.enrich_http.result.safeParse(out).success).toBe(true);
      expect(ofType(out.signals, "tls_host").map((s) => s.value)).toEqual([
        { host: "acme.example", protocol: "tls1.3", weaknesses: ["tls:3des"] },
      ]);
      expect(ofType(out.signals, "hosting")).toHaveLength(1);
      expect(ofType(out.signals, "tech")).toHaveLength(1);
      expect(ofType(out.signals, "security_headers")).toHaveLength(1);
    }
  });

  test("a home page ending on http gets no tls_host and no handshake; its headers are judged with https false", async () => {
    const probe = recordingProbe(["tls:3des"]);
    const out = await enrichHttpWith(hostDeps({ tlsProbe: probe.tlsProbe }))(
      { domain: "acme.example" },
      fake({ httpx: homeLine({ final_url: "http://acme.example/" }) }),
    );
    expect(ofType(out.signals, "tls_host")).toEqual([]);
    expect(probe.hosts).toEqual([]);
    expect(ofType(out.signals, "security_headers").map((s) => s.value.https)).toEqual([false]);
  });

  test("a home page landing on another domain gets both signals keyed by the final host", async () => {
    const probe = recordingProbe();
    const out = await enrichHttpWith(hostDeps({ tlsProbe: probe.tlsProbe }))(
      { domain: "acme.example" },
      fake({ httpx: homeLine({ final_url: "https://www.acme.io/" }) }),
    );
    const headers = ofType(out.signals, "security_headers");
    expect(headers.map((s) => [s.url, s.value.host])).toEqual([
      ["https://www.acme.io/", "www.acme.io"],
    ]);
    const tls = ofType(out.signals, "tls_host");
    expect(tls.map((s) => [s.url, s.value.host])).toEqual([
      ["https://www.acme.io/", "www.acme.io"],
    ]);
    expect(probe.hosts).toEqual(["www.acme.io"]);
    expect(out.finalUrl).toBe("https://www.acme.io/");
  });

  test("a home page landing on a site that never identifies one company gives no signals", async () => {
    const probe = recordingProbe();
    const out = await enrichHttpWith(hostDeps({ tlsProbe: probe.tlsProbe }))(
      { domain: "acme.example" },
      fake({
        httpx: homeLine({
          final_url: "https://linktr.ee/acme",
          tech: ["Next.js"],
          cdn_name: "cloudflare",
          cdn_type: "waf",
        }),
      }),
    );
    expect(out.signals).toEqual([]);
    expect(probe.hosts).toEqual([]);
  });

  test("a home page landing on a parking host gives no signals and no final url", async () => {
    const probe = recordingProbe();
    const out = await enrichHttpWith(hostDeps({ tlsProbe: probe.tlsProbe }))(
      { domain: "acme.example" },
      fake({
        httpx: homeLine({
          final_url: "https://www.afternic.com/forsale/acme.example",
          tech: ["Nginx"],
          cdn_name: "cloudflare",
          cdn_type: "waf",
        }),
      }),
    );
    expect(out).toEqual({ signals: [], finalUrl: null });
    expect(probe.hosts).toEqual([]);
  });

  test("a home page answering on an app host is left to the subdomains step", async () => {
    const probe = recordingProbe();
    const out = await enrichHttpWith(hostDeps({ tlsProbe: probe.tlsProbe }))(
      { domain: "acme.example" },
      fake({ httpx: await fixture("httpx.jsonl") }),
    );
    expect(ofType(out.signals, "security_headers")).toEqual([]);
    expect(ofType(out.signals, "tls_host")).toEqual([]);
    expect(probe.hosts).toEqual([]);
  });

  test("a line without tls gets no tls_host", async () => {
    const probe = recordingProbe();
    const out = await enrichHttpWith(hostDeps({ tlsProbe: probe.tlsProbe }))(
      { domain: "acme.example" },
      fake({ httpx: homeLine({ tls: undefined }) }),
    );
    expect(ofType(out.signals, "tls_host")).toEqual([]);
    expect(probe.hosts).toEqual([]);
    expect(ofType(out.signals, "security_headers")).toHaveLength(1);
  });

  test("a failed handshake probe leaves the weaknesses empty", async () => {
    const out = await enrichHttpWith(
      hostDeps({ tlsProbe: () => Promise.reject(new Error("socket hang up")) }),
    )({ domain: "acme.example" }, fake({ httpx: homeLine() }));
    expect(ofType(out.signals, "tls_host").map((s) => s.value.weaknesses)).toEqual([[]]);
  });
});

describe("subdomains", () => {
  test("subdomains are capped and classified", async () => {
    const many = Array.from({ length: 40 }, (_, i) => `n${i}.acme.example`);
    const hosts = pickHosts("acme.example", [
      ...many,
      "status.acme.example",
      "zz-docs-long.acme.example",
      "docs.acme.example",
    ]);
    expect(hosts).toHaveLength(20);
    expect(hosts.slice(0, 2)).toEqual(["docs.acme.example", "status.acme.example"]);

    const calls: { cmd: string; args: string[]; stdin?: string }[] = [];
    const ctx = fake(
      {
        subfinder: await fixture("subfinder.jsonl"),
        httpx: await fixture("httpx-subdomains.jsonl"),
      },
      calls,
    );
    const out = await enrichSubdomainsWith(hostDeps())({ domain: "acme.example" }, ctx);
    expect(STEPS.enrich_subdomains.result.safeParse(out).success).toBe(true);
    const sub = Object.fromEntries(
      ofType(out.signals, "subdomain").map((s) => [s.value.host, s.value]),
    );
    expect(Object.keys(sub).sort()).toEqual([
      "app.acme.example",
      "dead.acme.example",
      "docs.acme.example",
      "status.acme.example",
      "x.acme.example",
      "zz-long-internal-name.acme.example",
    ]);
    expect(sub["status.acme.example"]).toEqual({
      host: "status.acme.example",
      kind: "status",
      hosting: "Netlify",
    });
    expect(sub["docs.acme.example"]).toMatchObject({ kind: "docs", hosting: "GitHub Pages" });
    expect(sub["app.acme.example"]).toEqual({ host: "app.acme.example", kind: "app" });
    expect(sub["x.acme.example"]).toEqual({ host: "x.acme.example", kind: "other" });
    expect(calls.find((c) => c.cmd === "httpx")?.args).toContain("-tech-detect");
  });

  test("hosts that are not plain dns names are dropped before probing", async () => {
    const lines = [
      "status.acme.example",
      "x\nhttp://169.254.169.254/.acme.example",
      "UP.acme.example",
      "a b.acme.example",
    ]
      .map((host) => JSON.stringify({ host }))
      .join("\n");
    const calls: { cmd: string; args: string[]; stdin?: string }[] = [];
    const out = await enrichSubdomainsWith(hostDeps())(
      { domain: "acme.example" },
      fake({ subfinder: lines }, calls),
    );
    expect(
      ofType(out.signals, "subdomain")
        .map((s) => s.value.host)
        .sort(),
    ).toEqual(["status.acme.example", "up.acme.example"]);
    expect(calls.find((c) => c.cmd === "httpx")?.stdin).not.toContain("169.254");
  });

  test("a subfinder flood stops at the host cap and the step succeeds", async () => {
    const flood = `${dir}/bin/subfinder-flood`;
    let probed: string[] = [];
    const run: ToolRunner = async (cmd, _args, opts) => {
      if (cmd === "subfinder") return runTool(flood, [], { ...opts, maxOutputBytes: 1_000_000 });
      probed = (opts.stdin ?? "").trim().split("\n");
      return { stdout: "", stderr: "", code: 0 };
    };
    const out = await enrichSubdomainsWith(hostDeps())(
      { domain: "acme.example" },
      { run, signal, log },
    );
    expect(ofType(out.signals, "subdomain")).toHaveLength(20);
    expect(probed).toHaveLength(20);
  });

  test("no subdomains skips the probe", async () => {
    const calls: { cmd: string; args: string[]; stdin?: string }[] = [];
    const out = await enrichSubdomainsWith(hostDeps())(
      { domain: "acme.example" },
      fake({ subfinder: "" }, calls),
    );
    expect(out).toEqual({ signals: [] });
    expect(calls.map((c) => c.cmd).sort()).toEqual(["dnsx", "subfinder"]);
  });

  test("an app host found by subfinder and by the lookup is probed once", async () => {
    const calls: { cmd: string; args: string[]; stdin?: string }[] = [];
    const out = await enrichSubdomainsWith(hostDeps())(
      { domain: "acme.example" },
      fake(
        {
          subfinder: JSON.stringify({ host: "app.acme.example" }),
          dnsx: JSON.stringify({ host: "app.acme.example", a: ["203.0.113.5"] }),
          httpx: JSON.stringify({
            url: "https://app.acme.example",
            header: { x_vercel_id: "fra1::abcde-1" },
          }),
        },
        calls,
      ),
    );
    expect(calls.find((c) => c.cmd === "httpx")?.stdin).toBe("app.acme.example\n");
    expect(ofType(out.signals, "subdomain")).toHaveLength(1);
    expect(ofType(out.signals, "hosting")).toHaveLength(1);
  });

  const appHost = (host: string, extra: object) => JSON.stringify({ host, ...extra });

  test("app hosts that resolve are probed and their hosting is a signal", async () => {
    const calls: { cmd: string; args: string[]; stdin?: string }[] = [];
    const out = await enrichSubdomainsWith(hostDeps())(
      { domain: "acme.example" },
      fake(
        {
          dnsx: appHost("app.acme.example", { a: ["203.0.113.5"] }),
          httpx: JSON.stringify({
            url: "https://app.acme.example",
            header: { x_vercel_id: "fra1::abcde-1" },
          }),
        },
        calls,
      ),
    );
    const asked = calls
      .find((c) => c.cmd === "dnsx")
      ?.stdin?.trim()
      .split("\n");
    expect(asked?.slice(0, 4)).toEqual([
      "app.acme.example",
      "dashboard.acme.example",
      "console.acme.example",
      "portal.acme.example",
    ]);
    expect(asked).toHaveLength(5);
    expect(ofType(out.signals, "hosting")).toMatchObject([
      { value: { provider: "Vercel", host: "app.acme.example" }, step: "subdomains" },
    ]);
    expect(ofType(out.signals, "subdomain").map((s) => s.value)).toMatchObject([
      { host: "app.acme.example", kind: "app", hosting: "Vercel" },
    ]);
  });

  test("a wildcard domain gives no hosting from the fixed app hosts", async () => {
    const calls: { cmd: string; args: string[]; stdin?: string }[] = [];
    const run: ToolRunner = async (cmd, args, opts) => {
      calls.push({ cmd, args, stdin: opts.stdin });
      if (cmd === "dnsx") {
        const lines = (opts.stdin ?? "").trim().split("\n");
        return {
          stdout: lines.map((host) => JSON.stringify({ host, a: ["203.0.113.5"] })).join("\n"),
          stderr: "",
          code: 0,
        };
      }
      const out =
        cmd === "httpx"
          ? JSON.stringify({ url: "https://x.acme.example", header: { x_vercel_id: "a" } })
          : "";
      return { stdout: out, stderr: "", code: 0 };
    };
    const out = await enrichSubdomainsWith(hostDeps())(
      { domain: "acme.example" },
      { run, signal, log },
    );
    expect(calls.some((c) => c.cmd === "httpx")).toBe(false);
    expect(out).toEqual({ signals: [] });
  });

  test("a wildcard domain still probes the hosts subfinder found", async () => {
    const run: ToolRunner = async (cmd, _args, opts) => {
      if (cmd === "dnsx") {
        const lines = (opts.stdin ?? "").trim().split("\n");
        const stdout = lines.map((host) => JSON.stringify({ host, a: ["203.0.113.5"] })).join("\n");
        return { stdout, stderr: "", code: 0 };
      }
      const stdout =
        cmd === "subfinder"
          ? JSON.stringify({ host: "docs.acme.example" })
          : JSON.stringify({
              url: "https://docs.acme.example",
              header: { x_github_request_id: "a" },
            });
      return { stdout, stderr: "", code: 0 };
    };
    const out = await enrichSubdomainsWith(hostDeps())(
      { domain: "acme.example" },
      { run, signal, log },
    );
    expect(ofType(out.signals, "hosting").map((s) => s.value)).toEqual([
      { provider: "GitHub Pages", host: "docs.acme.example" },
    ]);
  });

  test("an app host's CNAME gives its hosting", async () => {
    const out = await enrichSubdomainsWith(hostDeps())(
      { domain: "acme.example" },
      fake({ dnsx: appHost("app.acme.example", { cname: ["cname.vercel-dns.com."] }) }),
    );
    expect(ofType(out.signals, "hosting").map((s) => s.value)).toEqual([
      { provider: "Vercel", host: "app.acme.example" },
    ]);
  });

  test("an app host redirecting off the domain gives no hosting signal", async () => {
    const out = await enrichSubdomainsWith(hostDeps())(
      { domain: "acme.example" },
      fake({
        dnsx: appHost("app.acme.example", { a: ["203.0.113.5"] }),
        httpx: JSON.stringify({
          url: "https://app.acme.example",
          final_url: "https://login.idp.example/sso",
          header: { x_vercel_id: "fra1::abcde-1" },
        }),
      }),
    );
    expect(ofType(out.signals, "hosting")).toEqual([]);
  });

  test("an app host whose CNAME points at a platform but redirects to the apex gives no app hosting", async () => {
    for (const final of ["https://acme.example/", "https://www.acme.example/login"]) {
      const out = await enrichSubdomainsWith(hostDeps())(
        { domain: "acme.example" },
        fake({
          dnsx: appHost("app.acme.example", { cname: ["cname.vercel-dns.com."] }),
          httpx: JSON.stringify({ url: "https://app.acme.example", final_url: final }),
        }),
      );
      const hosts = ofType(out.signals, "hosting").map((s) => s.value.host);
      expect(hosts).not.toContain("app.acme.example");
    }
  });

  test("app hosts get both signals; other subdomains and app hosts sending users to the main site get none", async () => {
    const probe = recordingProbe(["tls:cbc-sha1"]);
    const tls = { tls_version: "tls12", not_after: "2027-03-01T00:00:00Z" };
    const header = { x_content_type_options: "nosniff" };
    const probed = [
      {
        url: "https://app.acme.example",
        final_url: "https://app.acme.example/login",
        status_code: 200,
        header,
        tls,
      },
      { url: "https://status.acme.example", status_code: 200, header, tls },
      {
        url: "https://console.acme.example",
        final_url: "https://www.acme.example/",
        status_code: 200,
        header,
        tls,
      },
    ];
    const out = await enrichSubdomainsWith(hostDeps({ tlsProbe: probe.tlsProbe }))(
      { domain: "acme.example" },
      fake({
        subfinder: JSON.stringify({ host: "status.acme.example" }),
        dnsx: [
          appHost("app.acme.example", { a: ["203.0.113.5"] }),
          appHost("console.acme.example", { a: ["203.0.113.6"] }),
        ].join("\n"),
        httpx: probed.map((l) => JSON.stringify(l)).join("\n"),
      }),
    );
    expect(STEPS.enrich_subdomains.result.safeParse(out).success).toBe(true);
    const headers = ofType(out.signals, "security_headers");
    expect(headers.map((s) => s.value.host)).toEqual(["app.acme.example"]);
    expect(headers[0]).toMatchObject({
      step: "subdomains",
      strength: "strong",
      url: "https://app.acme.example/login",
    });
    expect(ofType(out.signals, "tls_host").map((s) => s.value)).toMatchObject([
      {
        host: "app.acme.example",
        protocol: "tls1.2",
        notAfter: "2027-03-01T00:00:00.000Z",
        weaknesses: ["tls:cbc-sha1"],
      },
    ]);
    expect(probe.hosts).toEqual(["app.acme.example"]);
    expect(ofType(out.signals, "subdomain")).toHaveLength(3);
  });

  test("an app host ending on another subdomain is not judged", async () => {
    const probe = recordingProbe();
    const out = await enrichSubdomainsWith(hostDeps({ tlsProbe: probe.tlsProbe }))(
      { domain: "acme.example" },
      fake({
        dnsx: appHost("app.acme.example", { a: ["203.0.113.5"] }),
        httpx: JSON.stringify({
          url: "https://app.acme.example",
          final_url: "https://login.acme.example/",
          status_code: 200,
          header: { x_content_type_options: "nosniff" },
          tls: { tls_version: "tls13" },
        }),
      }),
    );
    expect(ofType(out.signals, "security_headers")).toEqual([]);
    expect(ofType(out.signals, "tls_host")).toEqual([]);
    expect(probe.hosts).toEqual([]);
  });

  test("a failed handshake probe leaves an app host's weaknesses empty", async () => {
    const out = await enrichSubdomainsWith(
      hostDeps({ tlsProbe: () => Promise.reject(new Error("timeout")) }),
    )(
      { domain: "acme.example" },
      fake({
        dnsx: appHost("app.acme.example", { a: ["203.0.113.5"] }),
        httpx: JSON.stringify({
          url: "https://app.acme.example",
          status_code: 200,
          tls: { tls_version: "tls13" },
        }),
      }),
    );
    expect(ofType(out.signals, "tls_host").map((s) => s.value)).toEqual([
      { host: "app.acme.example", protocol: "tls1.3", weaknesses: [] },
    ]);
  });
});

/** An endoflife.date lookup answering from `byProduct`; records the products asked. */
const fakeEol = (byProduct: Record<string, EolRelease[]>) => {
  const asked: string[] = [];
  const eol: EolLookup = async (product) => {
    asked.push(product);
    return byProduct[product];
  };
  return { asked, eol };
};

const nginxRelease = [{ name: "1.24", isEol: true, eolFrom: "2024-04-23" }];
const homeWith = (tech: string[], extra: object = {}) =>
  JSON.stringify({ url: "https://acme.example", status_code: 200, tech, ...extra });
const eolOf = (out: { signals: Signal[] }) => ofType(out.signals, "eol_software");

describe("end-of-life software", () => {
  test("a detected version with a known cycle becomes eol_software", async () => {
    const out = await enrichHttpWith(hostDeps({ eol: fakeEol({ nginx: nginxRelease }).eol }))(
      { domain: "acme.example" },
      fake({ httpx: homeWith(["Nginx:1.24.0"]) }),
    );
    expect(eolOf(out)).toMatchObject([
      {
        step: "http",
        strength: "medium",
        evidence: "httpx tech: Nginx:1.24.0",
        value: {
          host: "acme.example",
          product: "nginx",
          version: "1.24.0",
          cycle: "1.24",
          isEol: true,
          eolFrom: "2024-04-23",
        },
      },
    ]);
  });

  test("a supported cycle is emitted with isEol false and no eolFrom", async () => {
    const out = await enrichHttpWith(
      hostDeps({ eol: fakeEol({ php: [{ name: "8.3", isEol: false, eolFrom: null }] }).eol }),
    )({ domain: "acme.example" }, fake({ httpx: homeWith(["PHP:8.3.1"]) }));
    expect(eolOf(out).map((s) => s.value)).toEqual([
      { host: "acme.example", product: "php", version: "8.3.1", cycle: "8.3", isEol: false },
    ]);
  });

  test("tech without a version, without a mapped product or without a cycle gives none", async () => {
    const lookup = fakeEol({
      nginx: nginxRelease,
      php: [{ name: "8.3", isEol: false, eolFrom: null }],
    });
    const out = await enrichHttpWith(hostDeps({ eol: lookup.eol }))(
      { domain: "acme.example" },
      fake({ httpx: homeWith(["Nginx", "Cloudflare:1.0", "PHP:5.6.40"]) }),
    );
    expect(eolOf(out)).toEqual([]);
    expect(lookup.asked).toEqual(["php"]);
  });

  test("a failed lookup drops only the eol signals", async () => {
    const out = await enrichHttpWith(hostDeps({ eol: () => Promise.reject(new Error("down")) }))(
      { domain: "acme.example" },
      fake({ httpx: homeWith(["Nginx:1.24.0"]) }),
    );
    expect(eolOf(out)).toEqual([]);
    expect(ofType(out.signals, "tech")).toHaveLength(1);
  });

  test("the subdomains step detects tech and gives eol_software for app hosts only", async () => {
    const calls: { cmd: string; args: string[]; stdin?: string }[] = [];
    const out = await enrichSubdomainsWith(
      hostDeps({
        eol: fakeEol({ php: [{ name: "7.4", isEol: true, eolFrom: "2022-11-28" }] }).eol,
      }),
    )(
      { domain: "acme.example" },
      fake(
        {
          subfinder: JSON.stringify({ host: "status.acme.example" }),
          dnsx: JSON.stringify({ host: "app.acme.example", a: ["203.0.113.5"] }),
          httpx: [
            { url: "https://app.acme.example", status_code: 200, tech: ["PHP:7.4.33"] },
            { url: "https://status.acme.example", status_code: 200, tech: ["PHP:7.4.33"] },
          ]
            .map((l) => JSON.stringify(l))
            .join("\n"),
        },
        calls,
      ),
    );
    expect(calls.find((c) => c.cmd === "httpx")?.args).toContain("-tech-detect");
    expect(eolOf(out).map((s) => [s.step, s.value.host, s.value.product])).toEqual([
      ["subdomains", "app.acme.example", "php"],
    ]);
  });

  test("the http step leaves an app host's versions to the subdomains step", async () => {
    const lookup = fakeEol({ nginx: nginxRelease });
    const out = await enrichHttpWith(hostDeps({ eol: lookup.eol }))(
      { domain: "acme.example" },
      fake({ httpx: await fixture("httpx.jsonl") }),
    );
    expect(eolOf(out)).toEqual([]);
    expect(lookup.asked).toEqual([]);
    expect(ofType(out.signals, "tech").length).toBeGreaterThan(0);
  });
});

describe("tool failure", () => {
  test("tool failure fails the job", async () => {
    const run: ToolRunner = (_cmd, args, opts) => runTool(`${dir}/bin/failer`, args, opts);
    await expect(dnsWith()({ domain: "acme.example" }, { run, signal, log })).rejects.toThrow(
      /exited with code 3/,
    );
    await expect(enrichHttp({ domain: "acme.example" }, { run, signal, log })).rejects.toThrow(
      /exited with code 3/,
    );
    await expect(
      enrichSubdomains({ domain: "acme.example" }, { run, signal, log }),
    ).rejects.toThrow(/exited with code 3/);
  });
});

describe("dnsx resolvers", () => {
  const withConf = async (content: string | undefined) => {
    const path = `${await mkdtemp(join(tmpdir(), "resolv-"))}/resolv.conf`;
    if (content !== undefined) await Bun.write(path, content);
    return path;
  };
  const argsOf = async (resolvConf: string, call: "dnsx" | "hosts" | "dmarc") => {
    const calls: { cmd: string; args: string[] }[] = [];
    const ctx = { ...fake({ dnsx: "" }, calls), resolvConf };
    if (call === "dnsx") await dnsx("acme.example", ctx);
    else if (call === "hosts") await resolveHosts(["a.acme.example"], ctx);
    else await dmarcRecords("acme.example", ctx);
    return calls.map((c) => c.args);
  };

  test("the nameservers of resolv.conf are passed with -r", async () => {
    const path = await withConf("nameserver 127.0.0.53\n");
    for (const call of ["dnsx", "hosts", "dmarc"] as const) {
      for (const args of await argsOf(path, call)) {
        expect(args.slice(args.indexOf("-r"), args.indexOf("-r") + 2)).toEqual([
          "-r",
          "127.0.0.53",
        ]);
      }
    }
  });

  test("IPv4 and IPv6 nameservers join in order; comments and search lines are ignored", async () => {
    const path = await withConf(
      "# nameserver 9.9.9.9\nsearch corp.example\n; nameserver 8.8.4.4\nnameserver 10.0.0.2\nnameserver  fd00::1  \n",
    );
    const [args] = await argsOf(path, "dnsx");
    expect(args?.[args.indexOf("-r") + 1]).toBe("10.0.0.2,fd00::1");
  });

  test("a missing file or no nameservers passes no -r", async () => {
    for (const path of [await withConf(undefined), await withConf("search corp.example\n")]) {
      for (const args of await argsOf(path, "dnsx")) expect(args).not.toContain("-r");
    }
  });
});
