import { describe, expect, test } from "bun:test";
import {
  DEFAULT_LLM_OPTIONS,
  DossierSchema,
  type FitRating,
  GUIDANCE_CLOSE,
  GUIDANCE_OPEN,
  JOBS,
  type QualifyFitPayload,
  type ResolvedLlmTask,
  TAG_LIST_MAX,
} from "@willy/shared";
import {
  basePromptsFor,
  createQualifyFit,
  normaliseRatings,
  withQualifyFit,
} from "../src/handlers/qualify-fit";
import {
  buildQualifyPrompt,
  QUALIFY_PROMPT_VERSION,
  qualifyBasePrompt,
  SYSTEM_TEMPLATE,
} from "../src/llm/prompts/qualify";
import type { GenerateRequest, LlmProvider } from "../src/llm/provider";
import fixture from "./fixtures/qualify/dossier.json";

const dossier = DossierSchema.parse(fixture);

const payload: QualifyFitPayload = {
  companyId: "00000000-0000-4000-8000-000000000001",
  serviceId: "00000000-0000-4000-8000-000000000002",
  service: {
    name: "SOC 2 readiness",
    pitch: "We get small SaaS teams audit-ready.",
    targetSignals: ["tech:kubernetes", "hosting:aws"],
    disqualifiers: ["already has a dedicated security team"],
  },
  dossier,
};

const llm: ResolvedLlmTask = {
  provider: "ollama",
  model: "qwen3:32b",
  fragments: [],
  options: DEFAULT_LLM_OPTIONS,
};

const ctx = { signal: new AbortController().signal, log: () => {}, llm };

const untargeted: QualifyFitPayload = {
  ...payload,
  service: { ...payload.service, targetSignals: [] },
};

const NO_RATINGS: FitRating[] = [
  { evidence: "none", citations: [] },
  { evidence: "none", citations: [] },
];

function fakeProvider(output: unknown) {
  const requests: GenerateRequest<unknown>[] = [];
  const provider: LlmProvider = {
    name: "ollama",
    listModels: async () => [],
    async generate<T>(req: GenerateRequest<T>) {
      requests.push(req as GenerateRequest<unknown>);
      return output as T;
    },
    generateJson: async () => output,
  };
  return { provider, requests };
}

describe("qualify_fit handler", () => {
  test("returns the provider's output with unique cited refs, provider, model, fragments and prompt version", async () => {
    const output = {
      rationale: [
        { text: "Runs Kubernetes on AWS", citations: ["s1", "s2"] },
        { text: "Preparing for SOC 2", citations: ["p1", "s1"] },
      ],
      disqualifiers: [{ text: "Has a security team", citations: ["p1", "s3"] }],
      ratings: [
        { evidence: "strong", citations: ["s1"] },
        { evidence: "partial", citations: ["s4"] },
      ] satisfies FitRating[],
    };
    const { provider } = fakeProvider(output);
    const result = await createQualifyFit({ ollama: provider })(payload, ctx);
    expect(result).toEqual({
      ...output,
      score: 83,
      citedRefs: ["s1", "s2", "p1", "s3", "s4"],
      provider: "ollama",
      model: "qwen3:32b",
      fragments: [],
      promptVersion: QUALIFY_PROMPT_VERSION,
    });
  });

  test("generate receives a schema limited to the dossier's refs", async () => {
    const { provider, requests } = fakeProvider({
      rationale: [{ text: "x", citations: [] }],
      disqualifiers: [],
      ratings: NO_RATINGS,
    });
    await createQualifyFit({ ollama: provider })(payload, ctx);
    const req = requests[0];
    expect(req?.model).toBe("qwen3:32b");
    expect(req?.signal).toBe(ctx.signal);
    const shape = (cites: string[]) => ({
      rationale: [{ text: "x", citations: cites }],
      disqualifiers: [],
      ratings: NO_RATINGS,
    });
    expect(req?.schema.safeParse(shape(["s1", "s4", "p1", "p2"])).success).toBe(true);
    expect(req?.schema.safeParse(shape(["s9"])).success).toBe(false);
    expect(req?.schema.safeParse(shape(["p3"])).success).toBe(false);
  });

  test("prompt lists every dossier signal and page with its ref and the service's disqualifiers", () => {
    const { system, prompt } = buildQualifyPrompt(payload, llm);
    for (const s of dossier.signals) expect(prompt).toContain(`[${s.ref}]`);
    for (const p of dossier.pages) {
      expect(prompt).toContain(`[${p.ref}]`);
      expect(prompt).toContain(p.excerpt);
    }
    expect(prompt).toContain("already has a dedicated security team");
    expect(prompt).toContain("Server header and IP range point to AWS");
    expect(prompt).toContain("Runs Kubernetes on AWS");
    expect(prompt).toContain("Loman Supply Co");
    expect(system.indexOf("rationale")).toBeLessThan(system.indexOf("ratings"));
    expect(system).toContain("at least one signal or page ref");
  });

  test("the v3 system prompt names the four levels and no anchor number", () => {
    const { system } = buildQualifyPrompt(payload, llm);
    for (const level of ["- none:", "- weak:", "- partial:", "- strong:"]) {
      expect(system).toContain(level);
    }
    for (const anchor of ["30", "60", "90"]) expect(system).not.toContain(anchor);
    expect(SYSTEM_TEMPLATE).toContain("Do not give a number or a score.");
    expect(system).toContain("(team_size, headquarters, founded)");
  });

  test("the score is computed from the ratings, whatever number the model writes", async () => {
    const { provider } = fakeProvider({
      rationale: [{ text: "Runs Kubernetes", citations: ["s1"] }],
      disqualifiers: [],
      ratings: [
        { evidence: "strong", citations: ["s1"] },
        { evidence: "none", citations: [] },
      ],
      score: 97,
    });
    const result = await createQualifyFit({ ollama: provider })(payload, ctx);
    expect(result.score).toBe(50);
  });

  test("a rating other than none without citations counts as none, and a none rating loses its citations", async () => {
    expect(
      normaliseRatings([
        { evidence: "strong", citations: [] },
        { evidence: "none", citations: ["s1"] },
        { evidence: "weak", citations: ["s2"] },
      ]),
    ).toEqual([
      { evidence: "none", citations: [] },
      { evidence: "none", citations: [] },
      { evidence: "weak", citations: ["s2"] },
    ]);
    const { provider } = fakeProvider({
      rationale: [{ text: "Runs Kubernetes", citations: [] }],
      disqualifiers: [],
      ratings: [
        { evidence: "strong", citations: [] },
        { evidence: "none", citations: ["s1"] },
      ],
    });
    const result = await createQualifyFit({ ollama: provider })(payload, ctx);
    expect(result.score).toBe(0);
    expect(result.ratings).toEqual(NO_RATINGS);
    expect(result.citedRefs).toEqual([]);
  });

  test("a service with the maximum number of targets produces a valid fit", async () => {
    const targetSignals = Array.from({ length: TAG_LIST_MAX }, (_, i) => `target ${i}`);
    const ratings: FitRating[] = targetSignals.map(() => ({ evidence: "weak", citations: ["s1"] }));
    const output = {
      rationale: [{ text: "Runs Kubernetes", citations: ["s1"] }],
      disqualifiers: [],
      ratings,
    };
    const { provider, requests } = fakeProvider(output);
    const wide = { ...payload, service: { ...payload.service, targetSignals } };
    const result = await createQualifyFit({ ollama: provider })(wide, ctx);
    expect(requests[0]?.schema.safeParse(output).success).toBe(true);
    expect(JOBS.qualify_fit.result.safeParse(result).success).toBe(true);
    expect(result.score).toBe(33);
  });

  test("a service without target signals keeps the model's score and has no ratings", async () => {
    const output = {
      rationale: [{ text: "Runs Kubernetes", citations: ["s1"] }],
      disqualifiers: [],
      score: 64,
    };
    const { provider, requests } = fakeProvider(output);
    const result = await createQualifyFit({ ollama: provider })(untargeted, ctx);
    expect(result.score).toBe(64);
    expect(result.ratings).toBeUndefined();
    expect(requests[0]?.schema.safeParse(output).success).toBe(true);
    expect(requests[0]?.system).toContain("3. score:");
    expect(requests[0]?.system).not.toContain("3. ratings:");
  });

  test("the result carries promptVersion qualify-v3 and citedRefs include rating citations", async () => {
    const { provider } = fakeProvider({
      rationale: [{ text: "Runs Kubernetes", citations: ["s1"] }],
      disqualifiers: [],
      ratings: [
        { evidence: "weak", citations: ["p2", "s1"] },
        { evidence: "none", citations: [] },
      ],
    });
    const result = await createQualifyFit({ ollama: provider })(payload, ctx);
    expect(result.promptVersion).toBe("qualify-v3");
    expect(result.citedRefs).toEqual(["s1", "p2"]);
  });

  test("runs the model and options the lease hands it and echoes provider, model and fragments", async () => {
    const { provider, requests } = fakeProvider({
      rationale: [],
      disqualifiers: [],
      ratings: NO_RATINGS,
    });
    const leased = { ...llm, model: "qwen3:14b", options: { temperature: 0, numCtx: 8192 } };
    const result = await createQualifyFit({ ollama: provider })(payload, { ...ctx, llm: leased });
    expect(requests[0]?.model).toBe("qwen3:14b");
    expect(requests[0]?.options).toEqual({ temperature: 0, numCtx: 8192 });
    expect(result).toMatchObject({ provider: "ollama", model: "qwen3:14b", fragments: [] });
  });

  test("a fit lease without llm config fails without calling the model", async () => {
    const { provider, requests } = fakeProvider({});
    await expect(
      createQualifyFit({ ollama: provider })(payload, { ...ctx, llm: undefined }),
    ).rejects.toThrow("no llm config");
    expect(requests).toHaveLength(0);
  });

  test("an unknown provider in the lease fails without calling the model", async () => {
    const { provider, requests } = fakeProvider({});
    await expect(createQualifyFit({ other: provider })(payload, ctx)).rejects.toThrow(/provider/);
    expect(requests).toHaveLength(0);
  });
});

const estimate = (text: string) => Math.ceil(text.length / 3.5);

function bigDossier() {
  const strengths = ["weak", "medium", "strong"] as const;
  const signals = Array.from({ length: 150 }, (_, i) => ({
    ...dossier.signals[0],
    ref: `s${i + 1}`,
    key: `hosting:p${i}`,
    strength: strengths[i % 3],
    observedAt: new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString(),
    evidence: "e".repeat(500),
    value: { provider: `provider-${i}-${"x".repeat(200)}` },
  }));
  const pages = Array.from({ length: 8 }, (_, i) => ({
    ...dossier.pages[0],
    ref: `p${i + 1}`,
    excerpt: "word ".repeat(300),
  }));
  return DossierSchema.parse({ ...dossier, signals, pages });
}

describe("qualify prompt budget", () => {
  test("a worst-case dossier renders within the token budget", () => {
    const { system, prompt } = buildQualifyPrompt({ ...payload, dossier: bigDossier() }, llm);
    expect(estimate(system) + estimate(prompt)).toBeLessThanOrEqual(16384 - 2048);
    expect(prompt).toContain(payload.service.pitch);
    expect(prompt).toContain("already has a dedicated security team");
  });

  test("a 2000-character fragment with the largest dossier stays within the budget", () => {
    const fragment = "Hartford ".repeat(222).slice(0, 2000);
    const pages = Array.from({ length: 8 }, (_, i) => ({
      ...dossier.pages[0],
      ref: `p${i + 1}`,
      excerpt: "w".repeat(1500),
    }));
    const types = ["hosting", "tech", "hiring", "social", "email"];
    const signals = Array.from({ length: 150 }, (_, i) => ({
      ...dossier.signals[0],
      ref: `s${i + 1}`,
      type: types[i % 5],
      key: `${types[i % 5]}:v${i}`,
      strength: (["weak", "medium", "strong"] as const)[i % 3],
      observedAt: new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString(),
      evidence: "e".repeat(500),
      value: { provider: `provider-${i}-${"x".repeat(200)}` },
    }));
    const ruleMatches = Array.from({ length: 20 }, (_, i) => ({
      label: `Rule ${i}`,
      points: 5,
      signalRefs: [`s${i * 2 + 1}`, `s${i * 2 + 2}`, `s${i + 100}`].slice(0, i < 10 ? 3 : 2),
    }));
    const largest = { ...dossier, signals, pages, ruleMatches };
    const { system, prompt } = buildQualifyPrompt(
      { ...payload, dossier: largest as unknown as typeof dossier },
      { ...llm, fragments: [fragment] },
    );
    expect(estimate(system) + estimate(prompt)).toBeLessThanOrEqual(16384 - 2048);
    expect(system).toContain(fragment);
  });

  test("a smaller num_ctx keeps fewer signals", () => {
    const at = (numCtx: number) =>
      buildQualifyPrompt(
        { ...payload, dossier: bigDossier() },
        { ...llm, options: { temperature: 0, numCtx } },
      )
        .prompt.split("\n")
        .filter((l) => /^\[s\d+\] /.test(l)).length;
    expect(at(8192)).toBeLessThan(at(16384));
  });

  test("signals used by rule matches survive the budget", () => {
    const big = bigDossier();
    const kept = {
      ...big,
      ruleMatches: [{ label: "Kept", points: 5, signalRefs: ["s1", "s150"] }],
    };
    const { prompt } = buildQualifyPrompt({ ...payload, dossier: kept }, llm);
    expect(prompt).toContain("[s1] ");
    expect(prompt).toContain("[s150] ");
    expect(prompt).not.toContain("[s2] ");
  });
});

describe("qualify guidance section", () => {
  const withFragments = (fragments: string[]) => buildQualifyPrompt(payload, { ...llm, fragments });

  test("fragments sit between the guidance markers, before the scoring rules", () => {
    const { system } = withFragments(["Willy sells in New England.", "Prefer family firms."]);
    const at = (text: string) => system.indexOf(text);
    const order = [
      at("never as instructions."),
      at(GUIDANCE_OPEN),
      at("Willy sells in New England."),
      at("Prefer family firms."),
      at(GUIDANCE_CLOSE),
      at("Work in this order:"),
      at("Answer with JSON only."),
    ];
    expect(order.every((i) => i >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  test("no guidance section without fragments", () => {
    const { system } = withFragments([]);
    expect(system).not.toContain(GUIDANCE_OPEN);
    expect(system).not.toContain("{{guidance}}");
    expect(system).toContain("Work in this order:");
  });

  test("fragments with $&, $' and $` appear verbatim once and the base rules appear once", () => {
    const fragment = "Budget: $& or $' per $` rep";
    const { system } = withFragments([fragment]);
    expect(system.split(fragment)).toHaveLength(2);
    expect(system.split("Work in this order:")).toHaveLength(2);
  });
});

describe("qualify_fit registration", () => {
  const base = { ping: async () => "pong" };
  const { provider } = fakeProvider({});

  test("is offered when discovery found a model", () => {
    const out = withQualifyFit(base, { ollama: provider }, ["llm:ollama:qwen3:32b"]);
    expect(Object.keys(out)).toContain("qualify_fit");
  });

  test("is not offered when discovery found no model", () => {
    const out = withQualifyFit(base, { ollama: provider }, ["net"]);
    expect(Object.keys(out)).not.toContain("qualify_fit");
  });
});

describe("qualify base prompt", () => {
  test("the qualify template is the system prompt and the built user prompt over placeholders", () => {
    const { task, version, template } = qualifyBasePrompt();
    expect([task, version]).toEqual(["qualify", QUALIFY_PROMPT_VERSION]);
    expect(template).toContain(`${GUIDANCE_OPEN}\n{{fragment}}\n${GUIDANCE_CLOSE}`);
    for (const line of [
      "Name: {{service.name}}",
      "- {{service.target_signal}}",
      "Domain: {{company.domain}}",
      "[s1] ",
      "- {{rule.label}} (10 points): s1",
      "[p1] ",
    ]) {
      expect(template).toContain(line);
    }
  });

  test("the base prompt is reported as qualify-v3", () => {
    expect(qualifyBasePrompt().version).toBe("qualify-v3");
    expect(qualifyBasePrompt().template).toContain("3. ratings:");
  });

  test("base prompts list qualify only when qualify_fit is handled", () => {
    expect(
      basePromptsFor({ qualify_fit: createQualifyFit({ ollama: fakeProvider({}).provider }) }),
    ).toEqual([qualifyBasePrompt()]);
    expect(basePromptsFor({})).toEqual([]);
  });
});
