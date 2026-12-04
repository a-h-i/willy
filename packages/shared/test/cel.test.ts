import { describe, expect, test } from "bun:test";
import {
  checkExpression,
  checkRules,
  type EvalSignal,
  evaluateRules,
  industryKeysOf,
} from "../src/cel";
import type { Rule } from "../src/rules";
import { SignalSchema, signalKey } from "../src/signals";

const NOW = new Date("2026-12-01T00:00:00Z");

const jobPost = (title: string, keywords: string[], over: Partial<EvalSignal> = {}): EvalSignal => {
  const value = { board: "greenhouse" as const, title, keywords };
  return {
    key: signalKey({ type: "job_post", url: "https://boards.example/loman", value }),
    type: "job_post",
    step: "jobs",
    strength: "medium",
    url: "https://boards.example/loman",
    observedAt: "2026-11-30T00:00:00Z",
    firstSeenAt: "2026-11-01T00:00:00Z",
    value,
    ...over,
  };
};

const mx: EvalSignal = {
  key: "mx_provider:google",
  type: "mx_provider",
  step: "dns",
  strength: "weak",
  url: "https://loman.example",
  observedAt: "2026-11-30T00:00:00Z",
  firstSeenAt: "2026-11-01T00:00:00Z",
  value: { provider: "google" },
};

const soc2: Rule = {
  kind: "signal",
  id: "soc2-hiring",
  label: "Hiring for SOC 2",
  filter: `s.type == "job_post" && s.value.keywords.exists(k, k == "SOC 2")`,
  test: { op: "exists" },
  effect: { points: 30 },
};

const evaluate = (
  rules: Rule[],
  signals: EvalSignal[],
  facts = {},
  completed = {},
  threshold = 25,
) => evaluateRules(rules, threshold, signals, facts, completed, NOW);

describe("evaluateRules", () => {
  test("spec example matches a SOC 2 job post", () => {
    const post = jobPost("Compliance lead", ["SOC 2"]);
    const result = evaluate([soc2], [post]);
    expect(result.score).toBe(30);
    expect(result.matches).toEqual([
      {
        ruleId: "soc2-hiring",
        label: "Hiring for SOC 2",
        points: 30,
        disqualify: false,
        signalKeys: [post.key],
        checked: [],
      },
    ]);
  });

  test("filter on a field other signal types lack matches only signals that have it", () => {
    const post = jobPost("Compliance lead", ["SOC 2"]);
    const rule: Rule = { ...soc2, filter: `s.value.keywords.exists(k, k == "SOC 2")` };
    const result = evaluate([rule], [mx, post]);
    expect(result.matches[0]?.signalKeys).toEqual([post.key]);
    expect(result.score).toBe(30);
  });

  test("unknown fact never matches, also negated", () => {
    const rule = (expr: string): Rule => ({
      kind: "fact",
      id: "size",
      label: "Size",
      expr,
      effect: { points: 10 },
    });
    expect(evaluate([rule("company.teamSize > 50")], []).matches).toEqual([]);
    expect(evaluate([rule("!(company.teamSize > 50)")], []).matches).toEqual([]);
    expect(evaluate([rule("company.teamSize > 50")], [], { teamSize: 60 }).score).toBe(10);
  });

  describe("fact rule errors", () => {
    const sizeRule = (expr: string): Rule => ({
      kind: "fact",
      id: "size",
      label: "Size",
      expr,
      effect: { points: 10 },
    });
    const run = (expr: string, facts: object) => {
      const errors: number[] = [];
      const result = evaluateRules([sizeRule(expr)], 25, [], facts, {}, NOW, (index) =>
        errors.push(index),
      );
      return { errors, result };
    };

    test("an unknown fact is a quiet non-match", () => {
      const { errors, result } = run("company.teamSize >= 200", {});
      expect(errors).toEqual([]);
      expect(result.matches).toEqual([]);
      expect(result.misses[0]?.reason).toEqual({ kind: "fact", known: false });
    });

    test("a known fact matches", () => {
      const { errors, result } = run("company.teamSize >= 200", { teamSize: 300 });
      expect(errors).toEqual([]);
      expect(result.matches).toHaveLength(1);
    });

    test("a broken expression on present data still reports an error", () => {
      const { errors, result } = run('company.teamSize + "x" > 1', { teamSize: 300 });
      expect(errors).toEqual([0]);
      expect(result.matches).toEqual([]);
    });
  });

  test("teamSize > 50 disqualifies", () => {
    const big: Rule = {
      kind: "fact",
      id: "too-big",
      label: "Too big",
      expr: "company.teamSize > 50",
      effect: { disqualify: true },
    };
    const result = evaluate([soc2, big], [jobPost("Lead", ["SOC 2"])], { teamSize: 80 });
    expect(result.score).toBe(30);
    expect(result.disqualified).toBe(true);
    expect(result.passed).toBe(false);
    expect(result.matches[1]).toMatchObject({ points: null, disqualify: true });
  });

  test("a matching rank rule is recorded with its factor and adds no points", () => {
    const slow: Rule = {
      kind: "fact",
      id: "big",
      label: "Big team",
      expr: "company.teamSize > 50",
      effect: { rank: 0.8 },
    };
    const result = evaluate([soc2, slow], [jobPost("Lead", ["SOC 2"])], { teamSize: 80 });
    expect(result.score).toBe(30);
    expect(result.passed).toBe(true);
    expect(result.disqualified).toBe(false);
    expect(result.matches[1]).toMatchObject({ points: null, disqualify: false, rank: 0.8 });
  });

  test("atLeast 3 needs three accepted signals and records all three", () => {
    const rule: Rule = { ...soc2, id: "many", test: { op: "atLeast", n: 3 } };
    const posts = ["a", "b", "c"].map((t) => jobPost(t, ["SOC 2"]));
    expect(evaluate([rule], posts.slice(0, 2)).matches).toEqual([]);
    expect(evaluate([rule], posts).matches[0]?.signalKeys).toEqual(posts.map((p) => p.key));
  });

  test("atLeast never counts one key twice", () => {
    const rule: Rule = { ...soc2, id: "many", test: { op: "atLeast", n: 2 } };
    const post = jobPost("a", ["SOC 2"]);
    const again = { ...post, step: "pages" as const };
    expect(evaluate([rule], [post, again]).matches).toEqual([]);
    const other = jobPost("b", ["SOC 2"]);
    expect(evaluate([rule], [post, again, other]).matches[0]?.signalKeys).toEqual([
      post.key,
      other.key,
    ]);
  });

  const noStatus: Rule = {
    kind: "signal",
    id: "no-status",
    label: "No status page",
    filter: `s.type == "page" && s.value.kind == "status"`,
    test: { op: "missing", steps: ["pages", "subdomains"] },
    effect: { points: 15 },
  };

  test("missing does not match before its steps completed", () => {
    const result = evaluate([noStatus], [], {}, { pages: new Date("2026-11-20T10:00:00Z") });
    expect(result.matches).toEqual([]);
  });

  test("missing matches after its steps completed and records when they were checked", () => {
    const completed = {
      pages: new Date("2026-11-20T10:00:00Z"),
      subdomains: new Date("2026-11-21T10:00:00Z"),
    };
    const result = evaluate([noStatus], [mx], {}, completed);
    expect(result.matches[0]).toMatchObject({
      signalKeys: [],
      checked: [
        { step: "pages", at: "2026-11-20T10:00:00.000Z" },
        { step: "subdomains", at: "2026-11-21T10:00:00.000Z" },
      ],
    });
  });

  test("missing does not match when a signal passes the filter", () => {
    const status: EvalSignal = {
      ...mx,
      key: "page:status",
      type: "page",
      step: "pages",
      value: { kind: "status" },
    };
    const completed = { pages: new Date("2026-11-20T10:00:00Z"), subdomains: new Date() };
    expect(evaluate([noStatus], [status], {}, completed).matches).toEqual([]);
  });

  test("a signal with an invalid timestamp does not break the evaluation", () => {
    const broken = jobPost("a", ["SOC 2"], { firstSeenAt: "not a date" });
    const result = evaluate([soc2, { ...soc2, id: "age", filter: "s.ageDays >= 0" }], [broken]);
    expect(result.matches.map((m) => m.ruleId)).toEqual(["soc2-hiring"]);
  });

  test("points count once per rule however many signals match", () => {
    const posts = ["a", "b", "c"].map((t) => jobPost(t, ["SOC 2"]));
    expect(evaluate([soc2], posts).score).toBe(30);
  });

  test("score at threshold passes, one below does not", () => {
    const small: Rule = { ...soc2, effect: { points: 25 } };
    const post = jobPost("a", ["SOC 2"]);
    expect(evaluate([small], [post], {}, {}, 25).passed).toBe(true);
    expect(evaluate([{ ...small, effect: { points: 24 } }], [post], {}, {}, 25).passed).toBe(false);
  });

  test("ageDays counts from first seen", () => {
    const rule: Rule = { ...soc2, filter: "s.ageDays >= 30", effect: { points: 5 } };
    expect(evaluate([rule], [jobPost("a", [])]).score).toBe(5);
    const fresh = jobPost("a", [], { firstSeenAt: "2026-11-25T00:00:00Z" });
    expect(evaluate([rule], [fresh]).score).toBe(0);
  });

  test("an invalid expression matches nothing", () => {
    expect(evaluate([{ ...soc2, filter: "s.value.nope ==" }], [jobPost("a", [])]).score).toBe(0);
  });
});

describe("evaluateRules misses", () => {
  const post = jobPost("Compliance lead", ["SOC 2"]);
  const noStatus: Rule = {
    kind: "signal",
    id: "no-status",
    label: "No status page",
    filter: `s.type == "page" && s.value.kind == "status"`,
    test: { op: "missing", steps: ["pages", "subdomains"] },
    effect: { points: 15 },
  };
  const status: EvalSignal = {
    ...mx,
    key: "page:status",
    type: "page",
    step: "pages",
    value: { kind: "status" },
  };

  test("a rule with no signal is a miss that scores nothing", () => {
    const result = evaluate([soc2], [mx]);
    expect(result.matches).toEqual([]);
    expect(result.score).toBe(0);
    expect(result.misses).toEqual([
      {
        ruleId: "soc2-hiring",
        label: "Hiring for SOC 2",
        points: 30,
        disqualify: false,
        reason: { kind: "none" },
      },
    ]);
  });

  test("atLeast short of n reports how many signals it found", () => {
    const rule: Rule = { ...soc2, id: "many", test: { op: "atLeast", n: 3 } };
    const posts = ["a", "b"].map((t) => jobPost(t, ["SOC 2"]));
    expect(evaluate([rule], posts).misses[0]?.reason).toEqual({
      kind: "short",
      needed: 3,
      signalKeys: posts.map((p) => p.key),
    });
  });

  test("an absence rule with a signal present names the offending signals", () => {
    const completed = { pages: new Date("2026-11-20T10:00:00Z"), subdomains: new Date() };
    expect(evaluate([noStatus], [status], {}, completed).misses[0]?.reason).toEqual({
      kind: "present",
      signalKeys: [status.key],
    });
  });

  test("an absence rule whose steps have not all completed is pending on the rest", () => {
    const result = evaluate([noStatus], [], {}, { pages: new Date("2026-11-20T10:00:00Z") });
    expect(result.misses[0]?.reason).toEqual({ kind: "pending", steps: ["subdomains"] });
  });

  test("a fact rule says whether the fact was false or unknown", () => {
    const rule = (expr: string): Rule => ({
      kind: "fact",
      id: "size",
      label: "Size",
      expr,
      effect: { points: 10 },
    });
    expect(
      evaluate([rule("company.teamSize > 50")], [], { teamSize: 5 }).misses[0]?.reason,
    ).toEqual({ kind: "fact", known: true });
    expect(evaluate([rule("company.teamSize > 50")], []).misses[0]?.reason).toEqual({
      kind: "fact",
      known: false,
    });
  });

  test("a disqualify rule that did not fire is a miss and changes no verdict", () => {
    const big: Rule = {
      kind: "fact",
      id: "too-big",
      label: "Too big",
      expr: "company.teamSize > 50",
      effect: { disqualify: true },
    };
    const result = evaluate([soc2, big], [post], { teamSize: 5 });
    expect(result.misses).toMatchObject([{ ruleId: "too-big", points: null, disqualify: true }]);
    expect(result).toMatchObject({ score: 30, passed: true, disqualified: false });
  });

  test("matched rules are not misses", () => {
    expect(evaluate([soc2], [post]).misses).toEqual([]);
  });
});

describe("fact and leader signals", () => {
  const teamSize = (count: number): EvalSignal => ({
    key: `team_size:${count}`,
    type: "team_size",
    step: "facts",
    strength: "medium",
    url: "https://loman.example/about",
    observedAt: "2026-11-30T00:00:00Z",
    firstSeenAt: "2026-11-30T00:00:00Z",
    value: { count, provider: "site", sources: ["https://loman.example/about"] },
  });
  const rule = (filter: string): Rule => ({ ...soc2, filter });

  test("a team size filter on the count evaluates", () => {
    const over50 = rule(`s.type == "team_size" && s.value.count > 50`);
    expect(evaluate([over50], [teamSize(80)]).matches).toHaveLength(1);
    expect(evaluate([over50], [teamSize(20)]).matches).toHaveLength(0);
  });

  test("a leader role filter evaluates", () => {
    const leader: EvalSignal = {
      ...teamSize(1),
      key: "leader:ada lovelace",
      type: "leader",
      value: {
        name: "Ada Lovelace",
        role: "founder",
        provider: "site",
        sources: ["https://loman.example/about"],
      },
    };
    expect(evaluate([rule(`s.value.role == "founder"`)], [leader]).matches).toHaveLength(1);
  });

  test("the company HQ country is a fact field", () => {
    const fact: Rule = {
      kind: "fact",
      id: "de",
      label: "DE",
      expr: `company.hqCountry == "DE"`,
      effect: { points: 10 },
    };
    expect(evaluate([fact], [], { hqCountry: "DE" }).score).toBe(10);
    expect(evaluate([fact], [], { hqCountry: "PT" }).score).toBe(0);
  });
});

describe("checkExpression", () => {
  test("check rejects an unknown field with the checker's message", () => {
    const result = checkExpression("signal", "s.value.nope == 1");
    expect(result.ok).toBe(false);
    expect(!result.ok && result.message).toContain("nope");
  });

  test("check rejects a non-boolean expression", () => {
    expect(checkExpression("signal", "s.type")).toEqual({
      ok: false,
      message: "expression must be true or false",
    });
  });

  test("check rejects an unknown variable in a fact rule", () => {
    expect(checkExpression("fact", `s.type == "x"`).ok).toBe(false);
  });

  test("check accepts a valid fact expression", () => {
    expect(checkExpression("fact", `company.region == "europe" && company.teamSize < 30`)).toEqual({
      ok: true,
    });
  });

  test("the tender CEL example type-checks", () => {
    const expr = `s.type == "tender" && s.value.role == "buyer" && s.value.matchedBy == "code" && s.ageDays < 60`;
    expect(checkExpression("signal", expr)).toEqual({ ok: true });
    expect(
      checkExpression(
        "signal",
        `s.type == "tender" && s.value.valueAmount > 100000.0 && s.value.cpv.exists(c, c.startsWith("72"))`,
      ),
    ).toEqual({ ok: true });
  });

  test("the cloud CEL example type-checks", () => {
    const expr = `s.type == "cloud_host" && s.value.area == "US" && s.value.region.startsWith("us-")`;
    expect(checkExpression("signal", expr)).toEqual({ ok: true });
  });

  test("every value field of every signal type type-checks in a filter", () => {
    for (const option of SignalSchema.options) {
      for (const field of Object.keys(option.shape.value.shape)) {
        const expr = `s.type == "${option.shape.type.value}" && s.value.${field} == s.value.${field}`;
        expect(checkExpression("signal", expr)).toEqual({ ok: true });
      }
    }
  });
});

test("checkRules reports each bad rule at its path", () => {
  const bad: Rule = { ...soc2, filter: "s.type" };
  const badFact: Rule = { kind: "fact", id: "f", label: "F", expr: "x", effect: { points: 1 } };
  const issues = checkRules([soc2, bad, badFact]);
  expect(issues.map((i) => i.path)).toEqual([
    ["rules", 1, "filter"],
    ["rules", 2, "expr"],
  ]);
});

describe("industries", () => {
  const health: Rule = {
    kind: "fact",
    id: "health",
    label: "Health",
    expr: `"health-and-care" in company.industries`,
    effect: { points: 10 },
  };

  test('"health-and-care" in company.industries matches a tagged company and not an untagged one', () => {
    expect(evaluate([health], [], { industries: ["logistics", "health-and-care"] }).score).toBe(10);
    expect(evaluate([health], [], { industries: [] }).misses[0]?.reason).toEqual({
      kind: "fact",
      known: true,
    });
  });

  test("industryKeysOf finds the keys tested against company.industries", () => {
    expect(industryKeysOf(`"health-and-care" in company.industries`)).toEqual(["health-and-care"]);
    expect(
      industryKeysOf(
        `company.industries.exists(x, x == "retail") || company.industries.exists(i, "mining" == i)`,
      ),
    ).toEqual(["mining", "retail"]);
    expect(industryKeysOf(`company.hqCountry == "retail" && "x" in ["x"]`)).toEqual([]);
    expect(industryKeysOf(`company.industries.exists(x, x in ["health", "mining"])`)).toEqual([
      "health",
      "mining",
    ]);
    expect(industryKeysOf(`["retail", "mining"].exists(k, k in company.industries)`)).toEqual([
      "mining",
      "retail",
    ]);
    expect(
      industryKeysOf(`["a"].exists(k, k == "b") && ("heal" + "th") in company.industries`),
    ).toEqual([]);
    expect(industryKeysOf("company.industries.exists(")).toEqual([]);
  });

  test("checkRules names an unknown industry at the rule's expression", () => {
    const both: Rule = {
      ...health,
      expr: `"health-and-care" in company.industries && "mining" in company.industries`,
    };
    expect(checkRules([soc2, both], new Set(["health-and-care"]))).toEqual([
      { path: ["rules", 1, "expr"], message: 'unknown industry "mining"' },
    ]);
    expect(checkRules([both])).toEqual([]);
  });

  test("checkRules refuses a missing test over tenders", () => {
    const noTender: Rule = {
      kind: "signal",
      id: "no-tender",
      label: "No tender",
      filter: `s.type == "tender"`,
      test: { op: "missing", steps: ["pages", "tenders"] },
      effect: { points: 5 },
    };
    expect(checkRules([noTender])).toEqual([
      {
        path: ["rules", 0, "test", "steps"],
        message: "tenders are never checked for a company without one; use exists",
      },
    ]);
  });
});

describe("matches() patterns", () => {
  test("a matches() pattern that does not compile is refused", () => {
    const inline = checkExpression("signal", 's.value.title.matches("(?i)devops")');
    expect(inline.ok).toBe(false);
    if (!inline.ok) expect(inline.message).toContain("lowerAscii()");

    const broken = checkExpression("signal", 's.value.title.matches("(devops")');
    expect(broken.ok).toBe(false);
    if (!broken.ok)
      expect(broken.message.startsWith("matches() pattern does not compile")).toBe(true);

    expect(checkExpression("signal", 's.value.title.lowerAscii().matches("devops")')).toEqual({
      ok: true,
    });
  });
});

describe("security signal fields", () => {
  const secSignal = (type: EvalSignal["type"], value: EvalSignal["value"]): EvalSignal => ({
    key: signalKey({ type, url: "https://acme.io", value } as never),
    type,
    step: "http",
    strength: "strong",
    url: "https://acme.io",
    observedAt: "2026-11-30T00:00:00Z",
    firstSeenAt: "2026-11-30T00:00:00Z",
    value,
  });
  const headers = (host: string, score: number) =>
    secSignal("security_headers", {
      host,
      https: true,
      score,
      missing: [],
      weak: [],
      weaknesses: [],
      cookies: 0,
      leaks: [],
    });
  const eol = (isEol: boolean) =>
    secSignal("eol_software", {
      host: "acme.io",
      product: "php",
      version: "7.4.33",
      cycle: "7.4",
      isEol,
    });
  const dmarc = (value: Record<string, unknown>) => secSignal("email_auth", value as never);
  const rule = (id: string, filter: string, points: number): Rule => ({
    ...soc2,
    id,
    filter,
    effect: { points },
  });
  const starter = [
    rule(
      "weak-headers-app",
      `s.type == "security_headers" && s.value.host.matches("^(app|dashboard|console|portal|my)[.][^.]+[.]") && s.value.score < 50`,
      10,
    ),
    rule("eol-software", `s.type == "eol_software" && s.value.isEol`, 5),
    rule("email-not-enforced", `s.type == "email_auth" && s.value.dmarc in ["missing", "none"]`, 5),
  ];

  test("security fields check and bind, bools included", () => {
    for (const f of [
      "s.value.weak.size() > 0",
      '"hsts" in s.value.missing',
      "s.value.score < 50",
      "s.value.daysLeft < 30",
      's.value.weaknesses.exists(w, w.startsWith("tls:legacy"))',
      's.value.dmarc in ["missing", "none"]',
      "s.value.isEol",
      "s.value.signed == false",
      "s.value.present && s.value.expired",
    ]) {
      expect(checkExpression("signal", f)).toEqual({ ok: true });
    }
  });

  test("the proposed starter rules score a weak app host, end-of-life software and unenforced DMARC", () => {
    const weak = [headers("app.acme.io", 45), eol(true), dmarc({ dmarc: "none", spf: "softfail" })];
    expect(evaluate(starter, weak).score).toBe(20);
    const fine = [
      headers("www.acme.io", 45),
      eol(false),
      dmarc({ dmarc: "reject", spf: "hardfail" }),
    ];
    expect(evaluate(starter, fine).score).toBe(0);
    expect(evaluate(starter, [dmarc({ spf: "missing" })]).score).toBe(0);
  });

  describe("signal filter errors", () => {
    const policyRule = rule("policy", `s.type == "email_auth" && s.value.dmarc == "none"`, 5);
    const run = (signals: EvalSignal[], filter = policyRule) => {
      const errors: number[] = [];
      const result = evaluateRules([filter], 25, signals, {}, {}, NOW, (index) =>
        errors.push(index),
      );
      return { errors, result };
    };

    test("a value field the signal lacks is a quiet non-match", () => {
      const { errors, result } = run([dmarc({ spf: "missing" })]);
      expect(errors).toEqual([]);
      expect(result.matches).toEqual([]);
    });

    test("a present value field matches", () => {
      const { errors, result } = run([dmarc({ dmarc: "none" })]);
      expect(errors).toEqual([]);
      expect(result.matches).toHaveLength(1);
    });

    test("a broken filter on present data still reports an error", () => {
      const broken = rule("broken", `s.type == "email_auth" && s.value.spf + 1 > 0`, 5);
      const { errors } = run([dmarc({ spf: "missing" })], broken);
      expect(errors).toEqual([0]);
    });
  });

  test("a bool and an int field bind from signal values", () => {
    const expired = rule("expired", `s.type == "tls_host" && s.value.daysLeft < 0`, 5);
    const tls = secSignal("tls_host", {
      host: "acme.io",
      protocol: "tls1.2",
      daysLeft: -3,
      weaknesses: [],
    });
    expect(evaluate([expired], [tls]).score).toBe(5);
    const unsigned = rule("unsigned", `s.type == "dnssec" && s.value.signed == false`, 5);
    expect(evaluate([unsigned], [secSignal("dnssec", { signed: false })]).score).toBe(5);
    expect(evaluate([unsigned], [secSignal("dnssec", { signed: true })]).score).toBe(0);
  });
});

describe("traits", () => {
  const factRule = (expr: string): Rule => ({
    kind: "fact",
    id: "t",
    label: "T",
    expr,
    effect: { points: 10 },
  });

  test("trait fields type-check in fact rules", () => {
    expect(checkExpression("fact", 'company.usesLlmApis == "yes"')).toEqual({ ok: true });
    expect(checkExpression("fact", '"soc2" in company.compliance')).toEqual({ ok: true });
    expect(checkExpression("fact", 'company.stage in ["seed", "series_a"]')).toEqual({ ok: true });
  });

  test("checkRules refuses a literal outside a trait's values", () => {
    expect(checkRules([factRule('company.stage == "series_c"')])).toEqual([
      { path: ["rules", 0, "expr"], message: 'unknown stage "series_c"' },
    ]);
    expect(checkRules([factRule('"hipaa" in company.compliance')])).toEqual([
      { path: ["rules", 0, "expr"], message: 'unknown compliance "hipaa"' },
    ]);
    expect(checkRules([factRule('company.stage in ["seed", "nope"]')])).toEqual([
      { path: ["rules", 0, "expr"], message: 'unknown stage "nope"' },
    ]);
    expect(checkRules([factRule('company.usesLlmApis == "yes"')])).toEqual([]);
  });

  test("a missed trait rule on an unresearched company is unresearched", () => {
    const rule = factRule('company.usesLlmApis == "yes"');
    const miss = (company: object) =>
      evaluateRules([rule], 0, [], company, {}, NOW).misses[0]?.reason;
    expect(miss({ researched: false })).toEqual({ kind: "unresearched" });
    expect(miss({ researched: true, usesLlmApis: "no" })).toEqual({ kind: "fact", known: true });
    expect(miss({})).toEqual({ kind: "fact", known: false });
  });

  test("a trait rule matches on the trait fields", () => {
    const rule = factRule('"soc2" in company.compliance');
    expect(
      evaluateRules([rule], 0, [], { researched: true, compliance: ["soc2"] }, {}, NOW).score,
    ).toBe(10);
  });
});

test("checkRules refuses a trait literal written with an index", () => {
  const rule: Rule = {
    kind: "fact",
    id: "t",
    label: "T",
    expr: 'company["stage"] == "series_c"',
    effect: { points: 1 },
  };
  expect(checkRules([rule])).toEqual([
    { path: ["rules", 0, "expr"], message: 'unknown stage "series_c"' },
  ]);
});
