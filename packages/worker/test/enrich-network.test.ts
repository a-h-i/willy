import { describe, expect, test } from "bun:test";
import { JOBS, type Signal } from "@willy/shared";
import { type DnsDeps, enrichDnsWith } from "../src/plugins/enrich/dns";
import { enrichHttp } from "../src/plugins/enrich/http";
import { enrichSubdomains, pickHosts } from "../src/plugins/enrich/subdomains";
import type { ToolRunner } from "../src/tools/ctx";
import { dmarcRecords } from "../src/tools/dnsx";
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

describe("dns", () => {
  test("dnsx output maps to mx, txt vendor and dns host signals", async () => {
    const calls: { cmd: string; args: string[]; stdin?: string }[] = [];
    const ctx = fake({ dnsx: await fixture("dnsx.jsonl") }, calls);
    const out = await dnsWith()({ domain: "acme.example" }, ctx);
    expect(JOBS.enrich_dns.result.safeParse(out).success).toBe(true);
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
    expect(JOBS.enrich_dns.result.safeParse(out).success).toBe(true);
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
  const dmarc = (out: string, calls: { args: string[]; stdin?: string }[] = []) =>
    dmarcRecords("acme.example", dmarcRunner(out, calls));

  test("reads NOERROR TXT, NXDOMAIN as none and silence as unknown", async () => {
    const calls: { args: string[]; stdin?: string }[] = [];
    const host = "_dmarc.acme.example";
    expect(
      await dmarc(line({ host, status_code: "NOERROR", txt: ["v=DMARC1; p=none"] }), calls),
    ).toEqual(["v=DMARC1; p=none"]);
    expect(calls[0]?.args).toContain("-rcode");
    expect(calls[0]?.stdin).toBe("_dmarc.acme.example\n");
    expect(await dmarc(line({ host, status_code: "NXDOMAIN" }))).toEqual([]);
    expect(await dmarc(line({ host, status_code: "NOERROR" }))).toEqual([]);
    expect(await dmarc("")).toBeUndefined();
    expect(await dmarc(line({ host, status_code: "SERVFAIL" }))).toBeUndefined();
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
    const out = await enrichHttp({ domain: "acme.example" }, ctx);
    expect(JOBS.enrich_http.result.safeParse(out).success).toBe(true);
    expect(out.finalUrl).toBe("https://app.acme.example/home");
    expect(calls[0]?.args).toContain("-tech-detect");
    expect(calls[0]?.args.join(" ")).toContain("-rl 2");
    expect(calls[0]?.args.join(" ")).toContain("User-Agent: willy/");

    const hosting = ofType(out.signals, "hosting");
    expect(hosting.map((s) => s.value)).toEqual([{ provider: "Vercel", host: "app.acme.example" }]);
    expect(hosting[0]).toMatchObject({
      strength: "strong",
      step: "http",
      url: "https://acme.example",
    });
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
    const out = await enrichHttp({ domain: "acme.example" }, fake({ httpx: line }));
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
    const out = await enrichHttp({ domain: "acme.example" }, fake({ httpx: line }));
    expect(ofType(out.signals, "hosting")).toEqual([]);
  });

  test("a hosting header signal carries the header line", async () => {
    const out = await enrichHttp(
      { domain: "acme.example" },
      fake({ httpx: await fixture("httpx.jsonl") }),
    );
    expect(ofType(out.signals, "hosting")[0]?.evidence).toBe("x-vercel-id: fra1::abcde-1");
  });

  test("an http-only site is probed by bare host and reports its http url with ip-owner hosting", async () => {
    const calls: { cmd: string; args: string[]; stdin?: string }[] = [];
    const ctx = fake({ httpx: await fixture("httpx-http-only.jsonl") }, calls);
    const out = await enrichHttp({ domain: "Plain.example" }, ctx);
    expect(calls[0]?.stdin).toBe("plain.example\n");
    expect(out.finalUrl).toBe("http://plain.example");
    expect(ofType(out.signals, "hosting")).toMatchObject([
      { value: { provider: "AWS" }, evidence: "ip-owner aws", strength: "medium" },
    ]);
    expect(ofType(out.signals, "cdn")).toEqual([]);
  });

  test("an unreachable site gives no signals and no final url", async () => {
    const failed = JSON.stringify({ url: "https://down.example", failed: true });
    const out = await enrichHttp({ domain: "down.example" }, fake({ httpx: failed }));
    expect(out).toEqual({ signals: [], finalUrl: null });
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
    const out = await enrichSubdomains({ domain: "acme.example" }, ctx);
    expect(JOBS.enrich_subdomains.result.safeParse(out).success).toBe(true);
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
    expect(calls.find((c) => c.cmd === "httpx")?.args).not.toContain("-tech-detect");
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
    const out = await enrichSubdomains(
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
    const out = await enrichSubdomains({ domain: "acme.example" }, { run, signal, log });
    expect(ofType(out.signals, "subdomain")).toHaveLength(20);
    expect(probed).toHaveLength(20);
  });

  test("no subdomains skips the probe", async () => {
    const calls: { cmd: string; args: string[]; stdin?: string }[] = [];
    const out = await enrichSubdomains({ domain: "acme.example" }, fake({ subfinder: "" }, calls));
    expect(out).toEqual({ signals: [] });
    expect(calls.map((c) => c.cmd).sort()).toEqual(["dnsx", "subfinder"]);
  });

  test("an app host found by subfinder and by the lookup is probed once", async () => {
    const calls: { cmd: string; args: string[]; stdin?: string }[] = [];
    const out = await enrichSubdomains(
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
    const out = await enrichSubdomains(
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
    const out = await enrichSubdomains({ domain: "acme.example" }, { run, signal, log });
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
    const out = await enrichSubdomains({ domain: "acme.example" }, { run, signal, log });
    expect(ofType(out.signals, "hosting").map((s) => s.value)).toEqual([
      { provider: "GitHub Pages", host: "docs.acme.example" },
    ]);
  });

  test("an app host's CNAME gives its hosting", async () => {
    const out = await enrichSubdomains(
      { domain: "acme.example" },
      fake({ dnsx: appHost("app.acme.example", { cname: ["cname.vercel-dns.com."] }) }),
    );
    expect(ofType(out.signals, "hosting").map((s) => s.value)).toEqual([
      { provider: "Vercel", host: "app.acme.example" },
    ]);
  });

  test("an app host redirecting off the domain gives no hosting signal", async () => {
    const out = await enrichSubdomains(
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
      const out = await enrichSubdomains(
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
