import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { anthropicConnector } from "../src/connectors/anthropic";
import { geminiConnector } from "../src/connectors/gemini";
import { openaiConnector } from "../src/connectors/openai";
import { createCooldowns } from "../src/cooldowns";
import { silentLogger } from "../src/log";

const live = process.env.WILLY_LIVE_TESTS === "1";
const geminiToken = process.env.WILLY_GEMINI_API_TOKEN;
const openaiKey = process.env.WILLY_OPENAI_API_TOKEN;
const openaiBaseUrl = process.env.WILLY_OPENAI_BASE_URL ?? "https://api.deepseek.com";
const openaiModelEnv = process.env.WILLY_LIVE_OPENAI_MODEL;
const anthropicToken = process.env.WILLY_ANTHROPIC_API_TOKEN;
const geminiModel = process.env.WILLY_LIVE_GEMINI_MODEL ?? "gemini-3.5-flash-lite";

/** The structured answer every model call in this file asks for. */
const FactsOutput = z.object({
  founded: z.number().int().nullable(),
  employees: z.number().int().nullable(),
});
const FACTS_JSON = z.toJSONSchema(FactsOutput) as Record<string, unknown>;
const FACTS_SYSTEM =
  "You read documents about a company and answer in JSON, null where they do not say.";
const FACTS_PROMPT =
  "When was Loman Brothers (loman.example) founded, and how many employees does it have?\n\nLoman Brothers was founded in 1949 and has about 85 employees.";

const ctx = () => ({ cooldowns: createCooldowns(), log: silentLogger });

describe("live providers (WILLY_LIVE_TESTS=1)", () => {
  test.skipIf(!live || !geminiToken)(
    "one Gemini call answers with the documented shape",
    async () => {
      const connector = geminiConnector({
        token: geminiToken ?? "",
        limits: { rpm: null, rpd: 1 },
      })(ctx());
      const output = await connector.generateJson({
        model: geminiModel,
        system: FACTS_SYSTEM,
        prompt: FACTS_PROMPT,
        jsonSchema: FACTS_JSON,
        signal: AbortSignal.timeout(90_000),
      });
      expect(FactsOutput.safeParse(output).success).toBe(true);
    },
    120_000,
  );

  test.skipIf(!live || !openaiKey)(
    "one OpenAI-compatible call answers with the documented shape",
    async () => {
      const connector = openaiConnector({
        baseUrl: openaiBaseUrl,
        apiKey: openaiKey ?? "",
        limits: { rpm: null, rpd: 2 },
      })(ctx());
      try {
        const models = await connector.listModels(AbortSignal.timeout(30_000));
        const openaiModel = openaiModelEnv ?? models[0] ?? "";
        expect(models).toContain(openaiModel);
        const output = await connector.generateJson({
          model: openaiModel,
          system: FACTS_SYSTEM,
          prompt: FACTS_PROMPT,
          jsonSchema: FACTS_JSON,
          signal: AbortSignal.timeout(90_000),
        });
        expect(FactsOutput.safeParse(output).success).toBe(true);
      } catch (err) {
        expect(String((err as Error).message)).not.toContain(openaiKey ?? "");
        throw err;
      }
    },
    150_000,
  );

  const anthropic = () =>
    anthropicConnector({ apiKey: anthropicToken ?? "", limits: { rpm: null, rpd: 2 } })(ctx());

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
    "one structured call on claude-haiku-5-5 matches its schema",
    () =>
      keyless(async () => {
        const output = await anthropic().generateJson({
          model: "claude-haiku-5-5",
          system: FACTS_SYSTEM,
          prompt: FACTS_PROMPT,
          jsonSchema: FACTS_JSON,
          signal: AbortSignal.timeout(90_000),
        });
        expect(FactsOutput.safeParse(output).success).toBe(true);
      }),
    120_000,
  );
});
