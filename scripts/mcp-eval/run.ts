import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { SQL } from "bun";
import type { EvalSeed, SeedSummary } from "../../packages/api/src/cli/mcp-eval-seed";
import { needyLeads, readyLeads, replaySaveDrafts, seedDrift } from "./checks";
import { buildPrompts, EVAL_MODEL, type EvalPrompt } from "./prompts";
import { parseStream } from "./stream";

const MCP_CONFIG = join(import.meta.dir, "mcp.json");
const DEFAULT_DIR = ".scratch/7a/eval";

/** The columns of a run's row, taken from its parsed stream. */
function rowOf(
  id: string,
  stats: ReturnType<typeof parseStream>,
  targets: { calls: number; tokens: number } | null,
  result: { pass: boolean | null; detail: string },
): Row {
  const { willyCalls, toolSearchCalls, tokensRead, charsRead, inputTokens, errors, durationMs } =
    stats;
  return {
    id,
    ...{ willyCalls, toolSearchCalls, tokensRead, charsRead, inputTokens, errors, durationMs },
    targetCalls: targets?.calls ?? null,
    targetTokens: targets?.tokens ?? null,
    ...result,
  };
}

export interface Row {
  id: string;
  willyCalls: number;
  targetCalls: number | null;
  toolSearchCalls: number;
  tokensRead: number;
  charsRead: number;
  targetTokens: number | null;
  inputTokens: number;
  errors: number;
  durationMs: number;
  pass: boolean | null;
  detail: string;
}

/** The `claude` invocation for one prompt: the pinned model, willy's config only, willy's tools allowed, ToolSearch the only built-in and tool search forced on. */
export function claudeCommand(prompt: string, model: string, mcpConfig: string) {
  return {
    env: { ENABLE_TOOL_SEARCH: "true" },
    args: [
      "claude",
      "-p",
      prompt,
      "--model",
      model,
      "--mcp-config",
      mcpConfig,
      "--strict-mcp-config",
      "--tools",
      "ToolSearch",
      "--setting-sources",
      "project",
      "--allowedTools",
      "mcp__willy,ToolSearch",
      "--output-format",
      "stream-json",
      "--verbose",
    ],
  };
}

export interface HeldOutPrompt {
  id: string;
  prompt: string;
}

/** What a run executes: the scripted prompts (narrowed by `only`) and a replay, or, given held-out prompts, those alone. */
export function planRun(
  scripted: EvalPrompt[],
  heldOut: HeldOutPrompt[],
  only: string[] | undefined,
) {
  if (heldOut.length > 0) return { prompts: [], heldOut, replay: false };
  const prompts = scripted.filter((p) => !only || only.includes(p.id));
  return { prompts, heldOut, replay: prompts.length > 0 };
}

/** A failed result when the run's init event shows willy unconnected or ToolSearch missing. */
function configFault(stats: ReturnType<typeof parseStream>) {
  if (stats.willyConnected === false) {
    return { pass: false, detail: "willy not connected: a config fault, not an agent failure" };
  }
  if (stats.toolSearchLoaded === false) {
    return { pass: false, detail: "ToolSearch not loaded: a config fault, not an agent failure" };
  }
  return null;
}

const shell = (args: string[]) =>
  args.map((a) => (/^[\w./:=@-]+$/.test(a) ? a : JSON.stringify(a))).join(" ");

/** A count against its target, marked with `!` when over it. */
const against = (value: number, target: number | null) =>
  target === null ? `${value}` : `${value} / ${target}${value > target ? " !" : ""}`;

/** The table of runs: willy calls and ToolSearch calls apart, tokens read as characters and a quarter of them, input tokens, errors, runtime, pass; a count over its target is marked `!`. */
export function formatTable(rows: Row[]): string {
  const head = [
    "prompt",
    "willy calls",
    "ToolSearch",
    "tokens read (est.)",
    "chars read",
    "input tokens",
    "errors",
    "runtime",
    "pass",
  ];
  const mark = (pass: boolean | null) => (pass === null ? "n/a" : pass ? "pass" : "FAIL");
  const body = rows.map((r) => [
    r.id,
    against(r.willyCalls, r.targetCalls),
    `${r.toolSearchCalls}`,
    against(r.tokensRead, r.targetTokens),
    `${r.charsRead}`,
    `${r.inputTokens}`,
    `${r.errors}`,
    `${(r.durationMs / 1000).toFixed(1)}s`,
    `${mark(r.pass)}: ${r.detail}`,
  ]);
  const all = [head, ...body];
  const widths = head.map((_, i) => Math.max(...all.map((row) => (row[i] ?? "").length)));
  const line = (row: string[]) => row.map((c, i) => c.padEnd(widths[i] ?? 0)).join("  ");
  return [line(head), ...body.map(line)].join("\n");
}

/** The seed's lead names, services and states, and the large company, for whoever writes prompts without seeing the design. */
export function renderSummary(summary: SeedSummary): string {
  const leads = summary.leads.map(
    (l) =>
      `| ${l.name} | ${l.domain} | ${l.status} | ${l.source ?? "-"} | ${l.topService ?? "-"} | ${l.fit ?? "-"} | ${l.currentDrafts} |`,
  );
  const people = summary.contacts.flatMap((c) =>
    c.people.map((p) => `- ${c.lead}: ${p.name} (${p.roleKinds.join(", ")})`),
  );
  return [
    "# Eval seed summary",
    "",
    `${summary.leads.length} leads, ${summary.leads.filter((l) => l.status === "ready").length} Ready, best first.`,
    "",
    "| Lead | Domain | Status | Source | Top service | Fit | Current drafts |",
    "|---|---|---|---|---|---|---|",
    ...leads,
    "",
    "## Services",
    "",
    ...summary.services.map((s) => `- ${s.name} (\`${s.slug}\`): ${s.state}`),
    "",
    "## Customer profiles",
    "",
    ...summary.profiles.map((p) => `- ${p.name}: ${p.services.join(", ")}`),
    "",
    "## Contacts known by name",
    "",
    ...people,
    "",
    "## The large company",
    "",
    `${summary.large.name} (${summary.large.domain}): ${summary.large.signals} signals, ${summary.large.contacts} contacts, ${summary.large.passingServices} passing services, ${summary.large.drafts} current drafts.`,
    "",
  ].join("\n");
}

function describe(p: EvalPrompt, model: string): string {
  const cmd = claudeCommand(p.prompt, model, MCP_CONFIG);
  return [
    `## ${p.id}`,
    `prompt: ${p.prompt}`,
    `targets: <= ${p.targetCalls} willy calls, <= ${p.targetTokens} tokens read`,
    "cwd: a fresh empty directory under the system temp dir, removed after the run",
    "env: CLAUDE_CONFIG_DIR=<a fresh empty directory under the system temp dir>, ANTHROPIC_API_KEY from the environment",
    `command: ${Object.entries(cmd.env)
      .map(([k, v]) => `${k}=${v}`)
      .join(" ")} ${shell(cmd.args)}`,
    "",
  ].join("\n");
}

async function runOne(
  p: { id: string; prompt: string },
  model: string,
  env: Record<string, string>,
  dir: string,
) {
  const cmd = claudeCommand(p.prompt, model, MCP_CONFIG);
  const startedAt = new Date();
  const cwd = mkdtempSync(join(tmpdir(), "willy-eval-"));
  const configDir = mkdtempSync(join(tmpdir(), "willy-eval-config-"));
  const proc = Bun.spawn(cmd.args, {
    cwd,
    env: { ...process.env, ...env, ...cmd.env, CLAUDE_CONFIG_DIR: configDir },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  await proc.exited;
  rmSync(cwd, { recursive: true, force: true });
  rmSync(configDir, { recursive: true, force: true });
  writeFileSync(join(dir, `${p.id}.jsonl`), out);
  if (err) writeFileSync(join(dir, `${p.id}.stderr.txt`), err);
  return { startedAt, stats: parseStream(out) };
}

async function replayRow(
  mcpUrl: string,
  token: string,
  db: SQL,
  calls: { name: string; input: unknown }[],
): Promise<Row> {
  const result = await replaySaveDrafts(mcpUrl, token, db, calls);
  return {
    id: "replay",
    willyCalls: 1,
    targetCalls: 1,
    toolSearchCalls: 0,
    tokensRead: 0,
    charsRead: 0,
    targetTokens: null,
    inputTokens: 0,
    errors: 0,
    durationMs: 0,
    ...result,
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      "dry-run": { type: "boolean", default: false },
      seed: { type: "string", default: `${DEFAULT_DIR}/seed.json` },
      "out-dir": { type: "string", default: DEFAULT_DIR },
      url: { type: "string", default: process.env.WILLY_EVAL_URL },
      only: { type: "string" },
      model: { type: "string", default: EVAL_MODEL },
      "held-out": { type: "string" },
      "run-id": { type: "string", default: new Date().toISOString().replaceAll(/[:.]/g, "-") },
    },
  });
  const seed = JSON.parse(readFileSync(resolve(values.seed as string), "utf8")) as EvalSeed;
  const heldOutFile: HeldOutPrompt[] = values["held-out"]
    ? JSON.parse(readFileSync(resolve(values["held-out"]), "utf8"))
    : [];
  const { prompts, heldOut, replay } = planRun(
    buildPrompts(seed),
    heldOutFile,
    values.only?.split(","),
  );
  const model = values.model as string;
  const outDir = resolve(values["out-dir"] as string);

  if (values["dry-run"]) {
    const summary = renderSummary(seed.summary);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "seed-summary.md"), summary);
    console.log(summary);
    console.log(`(also written to ${join(outDir, "seed-summary.md")})\n`);
    for (const p of prompts) console.log(describe(p, model));
    for (const h of heldOut)
      console.log(describe({ ...h, targetCalls: 0, targetTokens: 0 } as EvalPrompt, model));
    if (replay) {
      console.log(
        "## replay\nafter the prompts, re-sends the last save_drafts call any of them recorded through the legacy client; every item must answer unchanged (n/a when none was recorded)\n",
      );
    }
    console.log("## legacy smoke\nbun scripts/mcp-eval/legacy-smoke.ts\n");
    console.log("dry run: no client was started");
    return;
  }

  const base = values.url;
  const dbUrl = process.env.WILLY_EVAL_DATABASE_URL;
  if (!process.env.ANTHROPIC_API_KEY) {
    console.error(
      "set ANTHROPIC_API_KEY: each run starts with a fresh, empty CLAUDE_CONFIG_DIR, which holds no credentials",
    );
    process.exit(1);
  }
  if (!base || !dbUrl) {
    console.error("set WILLY_EVAL_URL (or --url) and WILLY_EVAL_DATABASE_URL");
    process.exit(1);
  }
  const dir = join(outDir, values["run-id"] as string);
  mkdirSync(dir, { recursive: true });
  const db = new SQL(dbUrl);
  const env = { WILLY_EVAL_URL: base, WILLY_EVAL_TOKEN: seed.token };
  const rows: Row[] = [];
  const finish = async (code: number) => {
    const table = formatTable(rows);
    writeFileSync(join(dir, "table.txt"), `${table}\n`);
    writeFileSync(join(dir, "rows.json"), `${JSON.stringify(rows, null, 2)}\n`);
    console.log(table);
    console.log(`\ntranscripts in ${dir}`);
    await db.close();
    process.exit(code);
  };
  const readyOrStop = async (id: string) => {
    const ready = await readyLeads(db);
    const drift = seedDrift(ready, seed.summary);
    if (drift) {
      console.error(`stopped before ${id}: ${drift}; reseed a fresh database`);
      await finish(1);
    }
    return ready.map((l) => l.id);
  };
  const calls: { name: string; input: unknown }[] = [];
  for (const p of prompts) {
    const readyAtStart = await readyOrStop(p.id);
    const needy = p.id === "top3-drafts" ? await needyLeads(db) : undefined;
    const { startedAt, stats } = await runOne(p, model, env, dir);
    calls.push(...stats.toolCalls);
    const result =
      configFault(stats) ?? (await p.check(db, seed, { ...stats, startedAt, needy, readyAtStart }));
    rows.push(rowOf(p.id, stats, { calls: p.targetCalls, tokens: p.targetTokens }, result));
  }
  if (replay) rows.push(await replayRow(`${base}/mcp`, seed.token, db, calls));
  for (const h of heldOut) {
    await readyOrStop(h.id);
    const { stats } = await runOne(h, model, env, dir);
    const result = configFault(stats) ?? { pass: null, detail: "read the transcript" };
    rows.push(rowOf(h.id, stats, null, result));
  }
  await finish(rows.some((r) => r.pass === false) ? 1 : 0);
}

if (import.meta.main) await main();
