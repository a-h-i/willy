import { expect } from "bun:test";
import type { Tool } from "@willy/harness";
import { StepResultSchema } from "@willy/shared/engine";
import { loadConfig } from "../src/config";
import { type PluginDeps, willyTools } from "../src/plugins";

export const NOW = new Date("2026-12-01T00:00:00.000Z");
export const logs: string[] = [];
const ctx = { signal: new AbortController().signal, log: (msg: string) => void logs.push(msg) };

export const baseConfig = (env: Record<string, string> = {}) =>
  loadConfig({ WILLY_API_URL: "http://api.test", WILLY_WORKER_TOKEN: "t", ...env });

/** Deps with every binary present and the network lookups answering nothing. */
export const deps = (over: Partial<PluginDeps> = {}): PluginDeps => ({
  config: baseConfig(),
  spacingMs: 0,
  now: () => NOW,
  probe: async () => true,
  dns: { dnssec: async () => undefined, dmarc: async () => undefined },
  host: { tlsProbe: async () => [], eol: async () => undefined },
  ...over,
});

export async function toolOf(name: string, over: Partial<PluginDeps> = {}): Promise<Tool> {
  const tool = (await willyTools(deps(over))).find((t) => t.declaration.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool;
}

/** Runs the tool and checks its result against the engine's result schema. */
export async function call(
  name: string,
  input: Record<string, unknown>,
  over: Partial<PluginDeps> = {},
) {
  const tool = await toolOf(name, over);
  return StepResultSchema.parse(await tool.run(input as never, ctx));
}

/** The error a call fails with. */
export const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => expect.unreachable("the call succeeded"),
    (e: unknown) => e,
  );

export const kinds = (out: { findings: { kind: string }[] }) => out.findings.map((f) => f.kind);
export const valueAt = (out: { findings: { kind: string; value: unknown }[] }, kind: string) =>
  out.findings.find((f) => f.kind === kind)?.value;
