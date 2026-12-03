import { describe, expect, test } from "bun:test";
import {
  DEFAULT_LLM_OPTIONS,
  DossierSchema,
  type FitRating,
  JOBS,
  QUALIFY_PROMPT_VERSION,
  type QualifyFitPayload,
  qualifyRecipe,
  type ResolvedLlmTask,
  TAG_LIST_MAX,
} from "@willy/shared";
import { basePromptsFor, createQualifyFit, withQualifyFit } from "../src/handlers/qualify-fit";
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

describe("base prompts", () => {
  test("base prompts list qualify only when qualify_fit is handled", () => {
    expect(
      basePromptsFor({ qualify_fit: createQualifyFit({ ollama: fakeProvider({}).provider }) }),
    ).toEqual([qualifyRecipe()]);
    expect(basePromptsFor({})).toEqual([]);
  });
});
