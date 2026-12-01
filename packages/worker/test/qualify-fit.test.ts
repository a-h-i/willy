import { describe, expect, test } from "bun:test";
import {
  DEFAULT_LLM_OPTIONS,
  DossierSchema,
  QUALIFY_PROMPT_VERSION,
  type QualifyFitPayload,
  type ResolvedLlmTask,
} from "@willy/shared";
import { createQualifyFit, withQualifyFit } from "../src/handlers/qualify-fit";
import { buildQualifyPrompt } from "../src/llm/prompts/qualify";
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

function fakeProvider(output: unknown) {
  const requests: GenerateRequest<unknown>[] = [];
  const provider: LlmProvider = {
    name: "ollama",
    listModels: async () => [],
    async generate<T>(req: GenerateRequest<T>) {
      requests.push(req as GenerateRequest<unknown>);
      return output as T;
    },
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
      score: 72,
    };
    const { provider } = fakeProvider(output);
    const result = await createQualifyFit({ ollama: provider })(payload, ctx);
    expect(result).toEqual({
      ...output,
      citedRefs: ["s1", "s2", "p1", "s3"],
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
      score: 10,
    });
    await createQualifyFit({ ollama: provider })(payload, ctx);
    const req = requests[0];
    expect(req?.model).toBe("qwen3:32b");
    expect(req?.signal).toBe(ctx.signal);
    const shape = (cites: string[]) => ({
      rationale: [{ text: "x", citations: cites }],
      disqualifiers: [],
      score: 10,
    });
    expect(req?.schema.safeParse(shape(["s1", "s4", "p1", "p2"])).success).toBe(true);
    expect(req?.schema.safeParse(shape(["s9"])).success).toBe(false);
    expect(req?.schema.safeParse(shape(["p3"])).success).toBe(false);
  });

  test("prompt lists every dossier signal and page with its ref, the service's disqualifiers and the score anchors", () => {
    const { system, prompt } = buildQualifyPrompt(payload);
    for (const s of dossier.signals) expect(prompt).toContain(`[${s.ref}]`);
    for (const p of dossier.pages) {
      expect(prompt).toContain(`[${p.ref}]`);
      expect(prompt).toContain(p.excerpt);
    }
    expect(prompt).toContain("already has a dedicated security team");
    expect(prompt).toContain("Server header and IP range point to AWS");
    expect(prompt).toContain("Runs Kubernetes on AWS");
    expect(prompt).toContain("Loman Supply Co");
    expect(system.indexOf("rationale")).toBeLessThan(system.indexOf("score"));
    for (const anchor of ["0-20: no fit", "30: weak", "60: plausible", "90: strong"]) {
      expect(system).toContain(anchor);
    }
    expect(system).toContain("at least one signal ref");
  });

  test("runs the model and options the lease hands it and echoes provider, model and fragments", async () => {
    const { provider, requests } = fakeProvider({ rationale: [], disqualifiers: [], score: 5 });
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
    const { system, prompt } = buildQualifyPrompt({ ...payload, dossier: bigDossier() });
    expect(estimate(system) + estimate(prompt)).toBeLessThanOrEqual(16384 - 2048);
    expect(prompt).toContain(payload.service.pitch);
    expect(prompt).toContain("already has a dedicated security team");
  });

  test("signals used by rule matches survive the budget", () => {
    const big = bigDossier();
    const kept = {
      ...big,
      ruleMatches: [{ label: "Kept", points: 5, signalRefs: ["s1", "s150"] }],
    };
    const { prompt } = buildQualifyPrompt({ ...payload, dossier: kept });
    expect(prompt).toContain("[s1] ");
    expect(prompt).toContain("[s150] ");
    expect(prompt).not.toContain("[s2] ");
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
