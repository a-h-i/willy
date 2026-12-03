import { describe, expect, test } from "bun:test";
import { Tokenizer } from "@huggingface/tokenizers";
import {
  buildQualifyPrompt,
  DEFAULT_LLM_OPTIONS,
  DossierSchema,
  EMBED_MODEL,
  JOBS,
  type QualifyFitPayload,
  qualifyOutputSchema,
} from "@willy/shared";
import { z } from "zod";
import { loadConfig } from "../src/config";
import { ensureModelFiles } from "../src/embed/files";
import { loadStaticModel } from "../src/embed/static-model";
import { createQualifyFit } from "../src/handlers/qualify-fit";
import { DEFAULT_OLLAMA_URL, ollamaProvider } from "../src/llm/ollama";
import { enrichDns } from "../src/plugins/enrich/dns";
import { enrichGithub } from "../src/plugins/enrich/github";
import { enrichHttp } from "../src/plugins/enrich/http";
import { enrichJobs } from "../src/plugins/enrich/jobs";
import { enrichPages } from "../src/plugins/enrich/pages";
import { enrichSubdomains } from "../src/plugins/enrich/subdomains";
import { fetchOk } from "../src/plugins/sources/common";
import { runTool } from "../src/tools/spawn";
import embedReference from "./fixtures/embed/embed-reference.json";
import dossierFixture from "./fixtures/qualify/dossier.json";

const live = process.env.WILLY_LIVE_TESTS === "1";
const signal = new AbortController().signal;

describe("pinned tools (WILLY_LIVE_TESTS=1)", () => {
  const tools: [string, string][] = [
    ["httpx", "-version"],
    ["dnsx", "-version"],
    ["subfinder", "-version"],
    ["willy-trafilatura", "--version"],
  ];
  for (const [bin, flag] of tools) {
    test.skipIf(!live)(`${bin} reports a version`, async () => {
      const { stdout, stderr } = await runTool(bin, [flag], { signal, timeoutMs: 30_000 });
      expect(`${stdout}${stderr}`).toMatch(/\d+\.\d+/);
    });
  }

  test.skipIf(!live)("trafilatura extracts text from HTML", async () => {
    const html =
      "<html><head><title>Hi</title></head><body><article><p>Hello world, a paragraph about security and trust.</p></article></body></html>";
    const { stdout } = await runTool("willy-trafilatura", [], {
      signal,
      stdin: html,
      timeoutMs: 30_000,
    });
    const out = JSON.parse(stdout);
    expect(out.title).toBe("Hi");
    expect(out.text).toContain("Hello world");
  });

  const ctx = { signal, log: () => {} };
  test.skipIf(!live)(
    "dns enricher passes the job schema on example.com",
    async () => {
      const out = await enrichDns({ domain: "example.com" }, ctx);
      expect(JOBS.enrich_dns.result.safeParse(out).success).toBe(true);
    },
    90_000,
  );
  test.skipIf(!live)(
    "http enricher passes the job schema on example.com",
    async () => {
      const out = await enrichHttp({ domain: "example.com" }, ctx);
      expect(JOBS.enrich_http.result.safeParse(out).success).toBe(true);
    },
    120_000,
  );
  test.skipIf(!live)(
    "subdomain enricher passes the job schema on example.com",
    async () => {
      const out = await enrichSubdomains({ domain: "example.com" }, ctx);
      expect(JOBS.enrich_subdomains.result.safeParse(out).success).toBe(true);
    },
    400_000,
  );
  test.skipIf(!live)(
    "pages enricher passes the job schema on example.com",
    async () => {
      const out = await enrichPages({ domain: "example.com", baseUrl: "https://example.com" }, ctx);
      expect(JOBS.enrich_pages.result.safeParse(out).success).toBe(true);
    },
    60_000,
  );
  test.skipIf(!live)(
    "jobs enricher passes the job schema on a public board",
    async () => {
      const out = await enrichJobs(
        { domain: "ashbyhq.com", name: "Ashby", careersLinks: ["https://jobs.ashbyhq.com/ashby"] },
        ctx,
      );
      expect(JOBS.enrich_jobs.result.safeParse(out).success).toBe(true);
    },
    60_000,
  );
  test.skipIf(!live || !process.env.WILLY_GITHUB_TOKEN)(
    "github enricher passes the job schema on a public org",
    async () => {
      const out = await enrichGithub(
        { domain: "github.com", name: "GitHub", githubLinks: ["https://github.com/github"] },
        ctx,
      );
      expect(JOBS.enrich_github.result.safeParse(out).success).toBe(true);
    },
    60_000,
  );
});

describe("qualify fit (WILLY_LIVE_TESTS=1)", () => {
  test.skipIf(!live)(
    "qwen3:32b fit on the fixture dossier returns output the payload's fit schema accepts",
    async () => {
      const payload: QualifyFitPayload = {
        companyId: "00000000-0000-4000-8000-000000000001",
        serviceId: "00000000-0000-4000-8000-000000000002",
        service: {
          name: "SOC 2 readiness",
          pitch: "We get small SaaS teams audit-ready.",
          targetSignals: ["tech:kubernetes", "hosting:aws"],
          disqualifiers: ["already has a dedicated security team"],
        },
        dossier: DossierSchema.parse(dossierFixture),
      };
      const ollama = ollamaProvider({
        baseUrl: process.env.WILLY_OLLAMA_URL ?? DEFAULT_OLLAMA_URL,
      });
      const options = DEFAULT_LLM_OPTIONS;
      const schema = qualifyOutputSchema(payload);
      const out = await createQualifyFit({ ollama })(payload, {
        signal: AbortSignal.timeout(600_000),
        log: () => {},
        llm: {
          provider: "ollama",
          model: "qwen3:32b",
          options,
          ...buildQualifyPrompt(payload, { fragments: [], options }),
          jsonSchema: z.toJSONSchema(schema),
        },
      });
      expect(schema.safeParse(out.output).success).toBe(true);
    },
    620_000,
  );
});

describe("embedding model (WILLY_LIVE_TESTS=1, downloads about 530 MB into the cache dir)", () => {
  test.skipIf(!live)(
    "the pinned model's vectors match embed-reference.json within cosine 0.999",
    async () => {
      const { cacheDir } = loadConfig({ ...process.env, WILLY_WORKER_TOKEN: "t" });
      const files = await ensureModelFiles(cacheDir, EMBED_MODEL, { signal, log: () => {} });
      const model = await loadStaticModel(files, EMBED_MODEL.dimensions);
      const tokenizer = new Tokenizer(await Bun.file(files["tokenizer.json"] as string).json(), {});
      const vectors = model.embed(embedReference.texts.map((t) => t.text));
      embedReference.texts.forEach((ref, i) => {
        expect(tokenizer.encode(ref.text, { add_special_tokens: false }).ids).toEqual(ref.ids);
        const v = vectors[i];
        expect(v).not.toBeNull();
        const dot = ref.vector.reduce((sum, x, j) => sum + x * (v?.[j] ?? 0), 0);
        expect(dot).toBeGreaterThan(0.999);
      });
    },
    30 * 60_000,
  );
});

describe("UK tender APIs (WILLY_LIVE_TESTS=1)", () => {
  const since = new Date(Date.now() - 86_400_000).toISOString().slice(0, 19);
  const onePage = async (url: string) => {
    const res = await fetchOk(url, { signal, log: () => {} });
    return ((await res.json()) as { releases: unknown[] }).releases;
  };
  test.skipIf(!live)(
    "FTS answers one page without a key",
    async () => {
      const base = "https://www.find-tender.service.gov.uk/api/1.0/ocdsReleasePackages";
      expect(await onePage(`${base}?updatedFrom=${since}&stages=tender,award&limit=1`)).toBeArray();
    },
    60_000,
  );
  test.skipIf(!live)(
    "CF answers one page without a key",
    async () => {
      const base = "https://www.contractsfinder.service.gov.uk/Published/Notices/OCDS/Search";
      expect(
        await onePage(`${base}?publishedFrom=${since}&stages=tender,award&limit=1`),
      ).toBeArray();
    },
    60_000,
  );
});
