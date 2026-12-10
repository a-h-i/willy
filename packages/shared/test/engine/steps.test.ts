import { describe, expect, test } from "bun:test";
import {
  ConnectorCapabilitySchema,
  modelCapability,
  StepJobPayloadSchema,
  ToolDeclarationSchema,
  toolCapability,
} from "@willy/shared/engine";
import type { z } from "zod";

const declaration = {
  name: "enrich.dns",
  version: "1.2.0",
  description: "Resolves a domain's DNS records.",
  inputSchema: { type: "object", properties: { domain: { type: "string" } } },
  sideEffect: false,
  lane: "deterministic" as const,
};

const llmCall = {
  kind: "llm" as const,
  connectors: ["llm:ollama:qwen3:14b", "llm:openai:gpt-5:search"],
  system: "You read company pages.",
  prompt: "List the leaders of example.com.",
  outputSchema: { type: "object" },
  findingMap: [
    { kind: "company.leader", each: "/leaders", value: "/name", url: "/source", quote: "/quote" },
    { kind: "company.summary", value: "/summary", url: "/summaryUrl" },
  ],
};

const payload = {
  runId: "0b6f1d2e-6a4c-4c41-9d4a-3e2b1c0a9f8e",
  nodeId: "leaders",
  call: llmCall,
};

function issuePaths(schema: z.ZodType, input: unknown) {
  const result = schema.safeParse(input);
  expect(result.success).toBe(false);
  return result.error?.issues.map((i) => i.path) ?? [];
}

describe("ToolDeclarationSchema", () => {
  test("accepts a declaration and names its capability", () => {
    expect(ToolDeclarationSchema.parse(declaration)).toEqual(declaration);
    expect(toolCapability(declaration.name)).toBe("tool:enrich.dns");
  });

  test("refuses a tool name that is not lower-case", () => {
    for (const name of ["Http", "_x", "a b", "1dns", "a:b", ""]) {
      expect(issuePaths(ToolDeclarationSchema, { ...declaration, name })).toEqual([["name"]]);
    }
  });

  test("refuses an unknown lane and a non-object input schema", () => {
    expect(issuePaths(ToolDeclarationSchema, { ...declaration, lane: "local_llm" })).toEqual([
      ["lane"],
    ]);
    expect(issuePaths(ToolDeclarationSchema, { ...declaration, inputSchema: "object" })).toEqual([
      ["inputSchema"],
    ]);
  });

  test("refuses a NUL in the input schema's keys and strings", () => {
    for (const inputSchema of [{ "x\u0000": "ok" }, { type: "object", title: "a\u0000" }]) {
      expect(issuePaths(ToolDeclarationSchema, { ...declaration, inputSchema })).toEqual([
        ["inputSchema"],
      ]);
    }
  });
});

describe("ConnectorCapabilitySchema", () => {
  test("accepts what modelCapability produces, with or without :search", () => {
    const connectors = [
      modelCapability("ollama", "qwen3"),
      modelCapability("ollama", "qwen3:32b"),
      modelCapability("openai", "gpt-5"),
      `${modelCapability("gemini", "gemini-2.5-pro")}:search`,
    ];
    for (const connector of connectors) {
      expect(ConnectorCapabilitySchema.safeParse(connector).success).toBe(true);
    }
  });

  test("refuses a capability that is not llm:<provider>:<model>", () => {
    for (const connector of [
      "llm:ollama",
      "llm",
      "tool:dns",
      "llm:OpenAI:gpt",
      "llm::gpt",
      "llm:a b:c",
    ]) {
      expect(ConnectorCapabilitySchema.safeParse(connector).success).toBe(false);
    }
  });
});

describe("StepJobPayloadSchema", () => {
  test("accepts an LLM call and a tool call", () => {
    expect(StepJobPayloadSchema.parse(payload)).toEqual(payload);
    const tool = {
      ...payload,
      call: { kind: "tool" as const, tool: "enrich.dns", input: { domain: "example.com" } },
    };
    expect(StepJobPayloadSchema.parse(tool)).toEqual(tool);
  });

  test("refuses an unknown call kind", () => {
    expect(issuePaths(StepJobPayloadSchema, { ...payload, call: { kind: "shell" } })).toEqual([
      ["call", "kind"],
    ]);
  });

  test("refuses a bad connector under its index, and an empty connector list", () => {
    const bad = {
      ...payload,
      call: { ...llmCall, connectors: ["llm:ollama:qwen3:14b", "llm:ollama"] },
    };
    expect(issuePaths(StepJobPayloadSchema, bad)).toEqual([["call", "connectors", 1]]);
    const none = { ...payload, call: { ...llmCall, connectors: [] } };
    expect(issuePaths(StepJobPayloadSchema, none)).toEqual([["call", "connectors"]]);
  });

  test("refuses a tool call naming a bad tool", () => {
    const bad = { ...payload, call: { kind: "tool", tool: "Dns", input: {} } };
    expect(issuePaths(StepJobPayloadSchema, bad)).toEqual([["call", "tool"]]);
  });

  test("refuses a finding map entry with a bad pointer or kind", () => {
    const pointers = ["a/b", "/a~2", "#/a"];
    for (const value of pointers) {
      const findingMap = [{ ...llmCall.findingMap[1], value }];
      const bad = { ...payload, call: { ...llmCall, findingMap } };
      expect(issuePaths(StepJobPayloadSchema, bad)).toEqual([["call", "findingMap", 0, "value"]]);
    }
    const kind = {
      ...payload,
      call: { ...llmCall, findingMap: [{ ...llmCall.findingMap[1], kind: "Bad" }] },
    };
    expect(issuePaths(StepJobPayloadSchema, kind)).toEqual([["call", "findingMap", 0, "kind"]]);
  });

  test("accepts the whole-document and escaped pointers", () => {
    const findingMap = [{ kind: "company.raw", value: "", url: "/a~1b/0/~0c" }];
    expect(
      StepJobPayloadSchema.safeParse({ ...payload, call: { ...llmCall, findingMap } }).success,
    ).toBe(true);
  });

  test("keeps a fromPrompt flag on a finding map entry and refuses a non-boolean one", () => {
    const entry = { kind: "company.raw", value: "/v", url: "/u", fromPrompt: true };
    const parsed = StepJobPayloadSchema.parse({
      ...payload,
      call: { ...llmCall, findingMap: [entry] },
    });
    expect(parsed.call.kind === "llm" && parsed.call.findingMap[0]?.fromPrompt).toBe(true);
    const bad = { ...payload, call: { ...llmCall, findingMap: [{ ...entry, fromPrompt: "yes" }] } };
    expect(issuePaths(StepJobPayloadSchema, bad)).toEqual([
      ["call", "findingMap", 0, "fromPrompt"],
    ]);
  });

  test("refuses an empty finding map", () => {
    const bad = { ...payload, call: { ...llmCall, findingMap: [] } };
    expect(issuePaths(StepJobPayloadSchema, bad)).toEqual([["call", "findingMap"]]);
  });

  test("refuses a run id that is not a uuid and a bad node id", () => {
    expect(issuePaths(StepJobPayloadSchema, { ...payload, runId: "run-1", nodeId: "a b" })).toEqual(
      [["runId"], ["nodeId"]],
    );
  });
});
