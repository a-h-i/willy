import { describe, expect, test } from "bun:test";
import type Anthropic from "@anthropic-ai/sdk";
import {
  acceptTraits,
  buildQualifyPrompt,
  DossierSchema,
  dossierRefs,
  FACTS_OUTPUT_SCHEMA,
  FactsOutputSchema,
  factsPrompt,
  fitOutputSchemaV3,
  JOBS,
  renderDocuments,
  researchPrompt,
  TRAITS,
  TRAITS_OUTPUT_SCHEMA,
  traitsPrompt,
} from "@willy/shared";
import { z } from "zod";
import { createCooldowns } from "../src/cooldowns";
import { anthropicProvider } from "../src/llm/anthropic";
import { createGeminiLimiter, geminiProvider } from "../src/llm/gemini";
import { createOpenAiLimiter, deepseekProvider, openaiProvider } from "../src/llm/openai";
import { createLimiter, nextLocalMidnight, nextMidnightUtc } from "../src/net/limits";
import { createDeepSeekSearchLimiter, deepseekSearch } from "../src/search/deepseek";
import { tavilySearch } from "../src/search/tavily";
import { wikidataLookup } from "../src/steps/wikidata";
import qualifyDossier from "./fixtures/qualify/dossier.json";

const live = process.env.WILLY_LIVE_TESTS === "1";
const deepseekToken = process.env.WILLY_DEEPSEEK_API_TOKEN;
const tavilyToken = process.env.WILLY_TAVILY_API_TOKEN;
const geminiToken = process.env.WILLY_GEMINI_API_TOKEN;
const openaiKey = process.env.WILLY_OPENAI_API_TOKEN;
const openaiBaseUrl = process.env.WILLY_OPENAI_BASE_URL ?? "https://api.deepseek.com";
const openaiModelEnv = process.env.WILLY_LIVE_OPENAI_MODEL;
const anthropicToken = process.env.WILLY_ANTHROPIC_API_TOKEN;
const geminiModel = process.env.WILLY_LIVE_GEMINI_MODEL ?? "gemini-3.5-flash-lite";

describe("live providers (WILLY_LIVE_TESTS=1)", () => {
  test.skipIf(!live)(
    "one Wikidata query answers with the documented shape",
    async () => {
      const result = await wikidataLookup("wikimediafoundation.org", {
        signal: AbortSignal.timeout(45_000),
        cooldowns: createCooldowns(),
      });
      expect(JOBS.wikidata_lookup.result.parse(result)).toEqual(result);
      expect(result.item?.id).toMatch(/^Q\d+$/);
    },
    60_000,
  );

  test.skipIf(!live || !tavilyToken)(
    "one Tavily search answers with the documented shape",
    async () => {
      const result = await tavilySearch(
        {
          query:
            '"Wikimedia Foundation" wikimediafoundation.org company employees headquarters founded',
          maxResults: 5,
          excludeDomains: ["wikimediafoundation.org"],
        },
        {
          token: tavilyToken ?? "",
          fetch,
          signal: AbortSignal.timeout(45_000),
          limiter: createLimiter({
            capability: "search:tavily",
            rpm: null,
            rpd: 1,
            resetAt: nextLocalMidnight,
          }),
          cooldowns: createCooldowns(),
        },
      );
      expect(JOBS.web_search.result.parse(result)).toEqual({ ...result, provider: "tavily" });
      expect(result.credits).toBeGreaterThanOrEqual(0);
    },
    60_000,
  );

  const deepseekDeps = () => ({
    token: deepseekToken ?? "",
    fetch,
    signal: AbortSignal.timeout(45_000),
    limiter: createDeepSeekSearchLimiter({ rpm: null, rpd: 2 }),
    cooldowns: createCooldowns(),
  });

  test.skipIf(!live || !deepseekToken)(
    "one DeepSeek search answers with the documented shape",
    async () => {
      const result = await deepseekSearch(
        {
          query:
            '"Wikimedia Foundation" wikimediafoundation.org company employees headquarters founded',
          maxResults: 5,
          excludeDomains: ["wikimediafoundation.org"],
        },
        deepseekDeps(),
      );
      expect(JOBS.web_search.result.parse({ ...result, provider: "deepseek" })).toEqual({
        ...result,
        provider: "deepseek",
      });
      expect(result.results.length).toBeGreaterThanOrEqual(1);
      expect(result.results.length).toBeLessThanOrEqual(5);
      for (const r of result.results) {
        const host = new URL(r.url).hostname;
        expect(
          host === "wikimediafoundation.org" || host.endsWith(".wikimediafoundation.org"),
        ).toBe(false);
      }
      expect(result.credits).toBe(1);
    },
    60_000,
  );

  test.skipIf(!live || !deepseekToken)(
    "a past-year DeepSeek search returns only results dated within the year",
    async () => {
      const result = await deepseekSearch(
        {
          query: '"Wikimedia Foundation" executive director interview OR podcast',
          maxResults: 10,
          excludeDomains: [],
          timeRange: "year",
        },
        deepseekDeps(),
      );
      const yearAgo = new Date();
      yearAgo.setUTCFullYear(yearAgo.getUTCFullYear() - 1);
      for (const r of result.results) {
        if (r.publishedAt)
          expect(new Date(r.publishedAt).getTime()).toBeGreaterThanOrEqual(yearAgo.getTime());
      }
    },
    60_000,
  );

  test.skipIf(!live || !geminiToken)(
    "one ungrounded Gemini call answers with the documented shape",
    async () => {
      const prompt = factsPrompt({ name: "Loman Brothers", domain: "loman.example" });
      const documents = [
        {
          ref: "d1",
          url: "https://directory.example/loman",
          text: "Loman Brothers was founded in 1949 and has about 85 employees.",
        },
      ];
      const provider = geminiProvider({
        token: geminiToken ?? "",
        cooldowns: createCooldowns(),
        limiter: createGeminiLimiter({ rpm: null, rpd: 1 }),
      });
      const output = await provider.generateJson({
        model: geminiModel,
        options: { temperature: 0, numCtx: 16384 },
        system: prompt.system,
        prompt: `${prompt.user}\n\n${renderDocuments(documents)}`,
        jsonSchema: FACTS_OUTPUT_SCHEMA,
        signal: AbortSignal.timeout(90_000),
      });
      expect(FactsOutputSchema.safeParse(output).success).toBe(true);
    },
    120_000,
  );

  test.skipIf(!live || !openaiKey)(
    "one OpenAI-compatible call answers with the documented shape",
    async () => {
      const prompt = factsPrompt({ name: "Loman Brothers", domain: "loman.example" });
      const documents = [
        {
          ref: "d1",
          url: "https://directory.example/loman",
          text: "Loman Brothers was founded in 1949 and has about 85 employees.",
        },
      ];
      const provider = openaiProvider({
        baseUrl: openaiBaseUrl,
        apiKey: openaiKey ?? "",
        cooldowns: createCooldowns(),
        limiter: createOpenAiLimiter({ rpm: null, rpd: 2 }),
      });
      try {
        const models = await provider.listModels(AbortSignal.timeout(30_000));
        const openaiModel = openaiModelEnv ?? models[0] ?? "";
        expect(models).toContain(openaiModel);
        const output = await provider.generateJson({
          model: openaiModel,
          options: { temperature: 0, numCtx: 16384 },
          system: prompt.system,
          prompt: `${prompt.user}\n\n${renderDocuments(documents)}`,
          jsonSchema: FACTS_OUTPUT_SCHEMA,
          signal: AbortSignal.timeout(90_000),
        });
        expect(FactsOutputSchema.safeParse(output).success).toBe(true);
      } catch (err) {
        expect(String((err as Error).message)).not.toContain(openaiKey ?? "");
        throw err;
      }
    },
    150_000,
  );

  test.skipIf(!live || !deepseekToken)(
    "one DeepSeek research answers a cited brief",
    async () => {
      const provider = deepseekProvider({
        apiKey: deepseekToken ?? "",
        cooldowns: createCooldowns(),
        limiter: createOpenAiLimiter({ rpm: null, rpd: 2 }, undefined, "llm:deepseek"),
      });
      try {
        const answer = await provider.research?.({
          model: "deepseek-flash",
          system: "You research companies on the web and cite every claim with a markdown link.",
          prompt:
            "Research posthog.com.\nSay what the company sells.\nSay how large it is and who it serves.",
          signal: AbortSignal.timeout(300_000),
        });
        expect(answer).toBeDefined();
        const sources = answer?.sources ?? [];
        expect(sources.length).toBeGreaterThanOrEqual(1);
        for (const source of sources) expect(source.url.startsWith("https://")).toBe(true);
        const cited = [...(answer?.text ?? "").matchAll(/\[w(\d+)\]/g)].map((m) => Number(m[1]));
        for (const n of cited) expect(sources.map((s) => s.n)).toContain(n);
      } catch (err) {
        expect(String((err as Error).message)).not.toContain(deepseekToken ?? "");
        throw err;
      }
    },
    330_000,
  );

  const anthropic = (onUsage?: (usage: Anthropic.Usage) => void) =>
    anthropicProvider({
      apiKey: anthropicToken ?? "",
      cooldowns: createCooldowns(),
      limiter: createLimiter({
        capability: "llm:anthropic",
        rpm: null,
        rpd: 2,
        resetAt: nextMidnightUtc,
      }),
      onUsage,
    });

  /** Runs `call`, asserting a failure's message does not carry the Anthropic key. */
  const keyless = async (call: () => Promise<void>) => {
    try {
      await call();
    } catch (err) {
      expect(String((err as Error).message)).not.toContain(anthropicToken ?? "");
      throw err;
    }
  };

  test.skipIf(!live || !anthropicToken)(
    "Anthropic lists models with structured outputs",
    () =>
      keyless(async () => {
        const models = await anthropic().listModels(AbortSignal.timeout(30_000));
        expect(models).toContain("claude-haiku-5-5");
        const dated = models.filter((id) => /-\d{8}$/.test(id));
        console.log(
          `anthropic models: ${dated.length} dated, ${models.length - dated.length} aliases`,
        );
      }),
    60_000,
  );

  test.skipIf(!live || !anthropicToken)(
    "one facts call on claude-haiku-5-5 matches FactsOutputSchema",
    () =>
      keyless(async () => {
        const prompt = factsPrompt({ name: "Loman Brothers", domain: "loman.example" });
        const documents = [
          {
            ref: "d1",
            url: "https://directory.example/loman",
            text: "Loman Brothers was founded in 1949 and has about 85 employees.",
          },
        ];
        const output = await anthropic().generateJson({
          model: "claude-haiku-5-5",
          options: { temperature: 0, numCtx: 16384 },
          system: prompt.system,
          prompt: `${prompt.user}\n\n${renderDocuments(documents)}`,
          jsonSchema: FACTS_OUTPUT_SCHEMA,
          signal: AbortSignal.timeout(90_000),
        });
        expect(FactsOutputSchema.safeParse(output).success).toBe(true);
      }),
    120_000,
  );

  test.skipIf(!live || !anthropicToken)(
    "one traits call on claude-sonnet-5-5 with thinking false is accepted by acceptTraits' input shape",
    () =>
      keyless(async () => {
        const sources = [
          {
            n: 1,
            url: "https://loman.example/about",
            title: "About Loman Brothers",
            citedText: "Loman Brothers sells to retailers across New England.",
          },
        ];
        const text = traitsPrompt(
          "Loman Brothers is a wholesale company selling to New England retailers [w1].",
          sources,
        );
        const output = await anthropic().generateJson({
          model: "claude-sonnet-5-5",
          options: { temperature: 0, numCtx: 16384 },
          system: text.system,
          prompt: text.user,
          jsonSchema: TRAITS_OUTPUT_SCHEMA,
          thinking: false,
          signal: AbortSignal.timeout(120_000),
        });
        expect(Object.keys(output as object).sort()).toEqual([...TRAITS].sort());
        expect(Array.isArray(acceptTraits(output, sources.length))).toBe(true);
      }),
    150_000,
  );

  test.skipIf(!live || !anthropicToken)(
    "two fits sharing the system prompt: the second reads the cache",
    () =>
      keyless(async () => {
        const usages: Anthropic.Usage[] = [];
        const provider = anthropic((usage) => usages.push(usage));
        const dossier = DossierSchema.parse(qualifyDossier);
        const options = { temperature: 0, numCtx: 16384 };
        const fit = (service: { name: string; pitch: string }) => {
          const targetSignals = ["tech:kubernetes", "hosting:aws"];
          const { system, user } = buildQualifyPrompt(
            {
              companyId: "00000000-0000-4000-8000-000000000001",
              serviceId: "00000000-0000-4000-8000-000000000002",
              service: { ...service, targetSignals, disqualifiers: [] },
              dossier,
            },
            { fragments: [], options },
          );
          const schema = fitOutputSchemaV3(dossierRefs(dossier), targetSignals.length);
          return provider.generateJson({
            model: "claude-haiku-5-5",
            options,
            system,
            prompt: user,
            jsonSchema: z.toJSONSchema(schema) as Record<string, unknown>,
            signal: AbortSignal.timeout(120_000),
          });
        };
        const started = performance.now();
        await fit({ name: "SOC 2 readiness", pitch: "We get small SaaS teams audit-ready." });
        console.log(`anthropic first fit: ${((performance.now() - started) / 1000).toFixed(1)} s`);
        await fit({ name: "Cloud cost review", pitch: "We cut AWS bills for growing teams." });
        expect(usages[1]?.cache_read_input_tokens ?? 0).toBeGreaterThan(0);
      }),
    300_000,
  );
  test.skipIf(!live || !anthropicToken)(
    "one Anthropic research on claude-sonnet-5-5 with max_uses 2 answers at least one https source and only cited [wN]",
    () =>
      keyless(async () => {
        const provider = anthropicProvider({
          apiKey: anthropicToken ?? "",
          cooldowns: createCooldowns(),
          limiter: createLimiter({
            capability: "llm:anthropic",
            rpm: null,
            rpd: 16,
            resetAt: nextMidnightUtc,
          }),
          maxUses: 2,
        });
        const prompt = researchPrompt({
          name: "PostHog",
          domain: "posthog.com",
          facts: {},
          services: [
            {
              slug: "cloud-cost",
              pitch: "We cut AWS bills for growing teams.",
              targetSignals: ["Runs on AWS", "No platform team"],
            },
          ],
        });
        const answer = await provider.research?.({
          model: "claude-sonnet-5-5",
          system: prompt.system,
          prompt: prompt.user,
          signal: AbortSignal.timeout(600_000),
        });
        expect(answer).toBeDefined();
        const sources = answer?.sources ?? [];
        expect(sources.length).toBeGreaterThanOrEqual(1);
        for (const source of sources) expect(source.url.startsWith("https://")).toBe(true);
        const cited = [...(answer?.text ?? "").matchAll(/\[w(\d+)\]/g)].map((m) => Number(m[1]));
        for (const n of cited) expect(sources.map((s) => s.n)).toContain(n);
        console.log(
          `anthropic research: ${sources.length} sources, ${answer?.seconds.toFixed(1)} s`,
        );
      }),
    630_000,
  );
});
