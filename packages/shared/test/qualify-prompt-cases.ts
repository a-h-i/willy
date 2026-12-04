import { DEFAULT_LLM_OPTIONS, type QualifyFitPayload } from "../src";
import { buildQualifyPrompt as oracle } from "./qualify-prompt-oracle";

export interface QualifyCase {
  name: string;
  payload: QualifyFitPayload;
  fragments: string[];
  numCtx: number;
}

const STRENGTHS = ["weak", "medium", "strong"] as const;
const KINDS = ["home", "about", "careers", "contact"] as const;

export function makePayload(opts: {
  signals: number;
  pages: number;
  targets?: number;
  ruleSignals?: number[];
  evidence?: number;
  excerpt?: number;
  pitch?: string;
  facts?: Record<string, unknown>;
}): QualifyFitPayload {
  const signals = Array.from({ length: opts.signals }, (_, i) => ({
    ref: `s${i + 1}`,
    key: `hosting:p${i}`,
    type: "hosting",
    step: "http",
    url: `https://example.test/${i}`,
    observedAt: new Date(Date.UTC(2026, 10, 1, 0, i % 600)).toISOString(),
    firstSeenAt: "2026-10-01T00:00:00.000Z",
    strength: STRENGTHS[i % 3],
    evidence: "e".repeat(opts.evidence ?? 300),
    value: { provider: `provider-${i}-${"x".repeat(60)}`, host: "example.test" },
  }));
  const pages = Array.from({ length: opts.pages }, (_, i) => ({
    ref: `p${i + 1}`,
    url: `https://example.test/page${i}`,
    kind: KINDS[i % 4],
    excerpt: "word ".repeat(Math.floor((opts.excerpt ?? 1500) / 5)),
    fetchedAt: "2026-11-01T00:00:00.000Z",
  }));
  const ruleMatches = opts.ruleSignals
    ? [{ label: "Rule", points: 5, signalRefs: opts.ruleSignals.map((n) => `s${n}`) }]
    : [{ label: "Nothing", points: null, signalRefs: [] }];
  return {
    companyId: "00000000-0000-4000-8000-000000000001",
    serviceId: "00000000-0000-4000-8000-000000000002",
    service: {
      name: "SOC 2 readiness",
      pitch: opts.pitch ?? "We get small SaaS teams audit-ready.",
      targetSignals: Array.from({ length: opts.targets ?? 2 }, (_, i) => `target ${i}`),
      disqualifiers: ["already has a dedicated security team"],
    },
    dossier: {
      company: {
        name: "Loman Supply Co",
        domain: "loman-supply.example",
        facts: opts.facts ?? { teamSize: 24 },
        sourceFacts: [{ source: "example-directory", facts: { country: "Germany" } }],
      },
      signals,
      ruleMatches,
      pages,
    },
  } as QualifyFitPayload;
}

export const NUM_CTXS = [8192, 12288, 16384, 24576, 32768];
const SIGNALS = [0, 1, 50, 200, 500];
const PAGES = [0, 3, 10];

const signalCountIn = (user: string) => user.split("\n").filter((l) => /^\[s\d+\] /.test(l)).length;

/** The smallest pitch padding at which the oracle starts dropping the single signal. */
function boundaryPad(evidence: number, numCtx: number): number {
  const at = (pad: number) =>
    makePayload({ signals: 1, pages: 0, evidence, pitch: "p".repeat(pad) });
  const dropsAt = (pad: number) =>
    signalCountIn(
      oracle(at(pad), { fragments: [], options: { ...DEFAULT_LLM_OPTIONS, numCtx } }).prompt,
    ) === 0;
  let lo = 0;
  let hi = 40_000;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (dropsAt(mid)) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

export function qualifyCases(): QualifyCase[] {
  const cases: QualifyCase[] = [];
  for (const numCtx of NUM_CTXS)
    for (const signals of SIGNALS)
      for (const pages of PAGES)
        cases.push({
          name: `ctx ${numCtx} signals ${signals} pages ${pages}`,
          payload: makePayload({ signals, pages }),
          fragments: [],
          numCtx,
        });
  for (const numCtx of NUM_CTXS) {
    cases.push({
      name: `ctx ${numCtx} rule-matched signals 200`,
      payload: makePayload({ signals: 200, pages: 3, ruleSignals: [1, 7, 150] }),
      fragments: [],
      numCtx,
    });
    cases.push({
      name: `ctx ${numCtx} huge fragment 500 signals 10 pages`,
      payload: makePayload({ signals: 500, pages: 10, ruleSignals: [2, 3] }),
      fragments: ["Hartford ".repeat(222).slice(0, 2000)],
      numCtx,
    });
    cases.push({
      name: `ctx ${numCtx} every droppable dropped`,
      payload: makePayload({ signals: 500, pages: 10, evidence: 120, excerpt: 3000 }),
      fragments: [],
      numCtx,
    });
    cases.push({
      name: `ctx ${numCtx} excerpts at the floor`,
      payload: makePayload({ signals: 0, pages: 10, excerpt: 20_000, pitch: "p".repeat(30_000) }),
      fragments: [],
      numCtx,
    });
    cases.push({
      name: `ctx ${numCtx} no targets`,
      payload: makePayload({ signals: 50, pages: 3, targets: 0 }),
      fragments: [],
      numCtx,
    });
  }
  cases.push({
    name: "no team size",
    payload: makePayload({ signals: 1, pages: 0, facts: {} }),
    fragments: [],
    numCtx: 8192,
  });
  const jobPost = (keywords: string[]) => {
    const payload = makePayload({ signals: 2, pages: 0 });
    payload.dossier.signals.push({
      ref: "s3",
      key: "job_post:lever:senior-accountant",
      type: "job_post",
      step: "jobs",
      url: "https://jobs.lever.co/acme",
      observedAt: "2026-11-01T00:00:00.000Z",
      firstSeenAt: "2026-10-01T00:00:00.000Z",
      strength: "medium",
      evidence: "lever board acme, slug guessed from the name",
      value: { board: "lever", title: "Senior Accountant", keywords },
    } as never);
    return payload;
  };
  cases.push({
    name: "job post with keywords",
    payload: jobPost(["ISO 27001", "compliance"]),
    fragments: [],
    numCtx: 8192,
  });
  cases.push({
    name: "job post with empty keywords",
    payload: jobPost([]),
    fragments: [],
    numCtx: 8192,
  });
  const numCtx = 8192;
  const duplicated = makePayload({ signals: 200, pages: 3, ruleSignals: [1] });
  for (const i of [5, 40, 90, 150]) {
    const sig = duplicated.dossier.signals[i];
    if (sig) sig.ref = "s2";
  }
  cases.push({
    name: "ctx 8192 duplicate signal refs",
    payload: duplicated,
    fragments: [],
    numCtx,
  });
  for (const evidence of [30, 60, 90, 120]) {
    const pad = boundaryPad(evidence, numCtx);
    for (const delta of [-2, -1, 0, 1])
      cases.push({
        name: `boundary evidence ${evidence} pad ${delta >= 0 ? "+" : ""}${delta}`,
        payload: makePayload({
          signals: 1,
          pages: 0,
          evidence,
          pitch: "p".repeat(Math.max(0, pad + delta)),
        }),
        fragments: [],
        numCtx,
      });
  }
  const researched = (opts: Parameters<typeof makePayload>[0], brief: string, sources: number) => {
    const payload = makePayload(opts);
    payload.dossier.research = {
      brief,
      sources: Array.from({ length: sources }, (_, i) => ({
        n: i + 1,
        ref: `w${i + 1}`,
        url: `https://www.source${i}.example/a/b?c=${i}`,
        title: `Source ${i} ${"t".repeat(i * 7)}\n  title`,
        citedText: "cited",
      })),
    };
    for (let i = 0; i < 3; i++)
      payload.dossier.signals.push({
        ref: `s${opts.signals + i + 1}`,
        key: `trait:t${i}:yes`,
        type: "trait",
        step: "research",
        url: "https://example.test",
        observedAt: "2026-01-01T00:00:00.000Z",
        firstSeenAt: "2026-01-01T00:00:00.000Z",
        strength: "weak",
        value: { trait: "usesLlmApis", answer: "yes", sources: ["w1"] },
      } as never);
    return payload;
  };
  const section = (name: string, chars: number) =>
    `${`## ${name}\n${"brief ".repeat(Math.ceil(chars / 6))}`.slice(0, chars - 1)}\n`;
  const briefs: [string, string][] = [
    ["short", "Acme sells seats [w1]."],
    ["preamble and sections", `Intro line.\n${section("Company", 900)}${section("Product", 1500)}`],
    ["six sections", ["A", "B", "C", "D", "E", "F"].map((n) => section(n, 900)).join("")],
    ["one long section", section("Only", 9000)],
    ["empty", ""],
  ];
  for (const numCtx of NUM_CTXS)
    for (const [name, brief] of briefs)
      for (const sources of [0, 3, 20])
        cases.push({
          name: `ctx ${numCtx} research ${name} sources ${sources}`,
          payload: researched({ signals: 200, pages: 8, evidence: 120 }, brief, sources),
          fragments: [],
          numCtx,
        });
  for (const pad of [15_000, 16_000, 17_000, 18_000])
    cases.push({
      name: `ctx 8192 research squeezed by pitch ${pad}`,
      payload: researched(
        { signals: 20, pages: 4, pitch: "p".repeat(pad) },
        briefs[2]?.[1] ?? "",
        5,
      ),
      fragments: [],
      numCtx: 8192,
    });
  cases.push({
    name: "ctx 4096 research squeezed",
    payload: researched({ signals: 20, pages: 4 }, briefs[2]?.[1] ?? "", 5),
    fragments: [],
    numCtx: 4096,
  });
  for (let evidence = 100; evidence <= 124; evidence++) {
    const pad = boundaryPad(110, numCtx);
    cases.push({
      name: `boundary grown evidence ${evidence}`,
      payload: makePayload({ signals: 1, pages: 0, evidence, pitch: "p".repeat(pad) }),
      fragments: [],
      numCtx,
    });
  }
  return cases;
}
