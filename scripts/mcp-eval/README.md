# MCP evaluation

Runs a fixed set of prompts through `claude` against a seeded willy database and checks the outcome.

Run everything from the repository root. Nothing is written to any Claude Code config: `claude` reads `scripts/mcp-eval/mcp.json` only (`--strict-mcp-config`). Each run starts `claude` in a fresh empty temp directory with ToolSearch as its only built-in tool (`--tools ToolSearch`) and tool search forced on (`ENABLE_TOOL_SEARCH=true`), and `--setting-sources project` from that empty directory, with `CLAUDE_CONFIG_DIR` pointing at a fresh temp directory. The fresh config directory holds no user CLAUDE.md, memory, hooks, plugins, settings or credentials. The empty directory has no project ones. It reads no repository, seed file, check or personal settings. The runs do not use `--bare`: it drops ToolSearch whatever `--tools` says. A run whose init event lacks ToolSearch or a connected willy fails as a config fault. Auth is `ANTHROPIC_API_KEY` from the environment only; no credentials are copied, and `run.ts` refuses to start without it. The "tokens read" column is characters / 4, an estimate to calibrate once against the API's token counter.

## Steps

1. Create an empty database whose name is not `willy`.
2. Seed it. The seed migrates the database first, then refuses unless it holds no companies or services:
   `WILLY_EVAL_DATABASE_URL=postgres://.../willy_eval bun run mcp-eval:seed`
   This writes `.scratch/7a/eval/seed.json` (mode 0600, holds the token) and prints the token once.
3. Start the API on that database. It keeps the seeded services (its default services go only into an empty table) and adds its default sources, disabled.
4. See what will run, without running a client:
   `bun run mcp-eval:run -- --dry-run`
   It prints the seed summary (also written to `.scratch/7a/eval/seed-summary.md`), every prompt with its targets and the exact `claude` command.
5. Run it:
   `WILLY_EVAL_URL=http://localhost:PORT WILLY_EVAL_DATABASE_URL=... bun run mcp-eval:run`
   Options: `--only id,id`, `--model`, `--seed`, `--out-dir`, `--held-out file.json` (a JSON array of `{ id, prompt }`). A held-out run executes only those prompts (`--only` is ignored), each against the seed as it is: no scripted prompts first, no replay, no check; judge them by reading the transcripts.
6. Legacy client smoke: `WILLY_EVAL_URL=... WILLY_EVAL_TOKEN=... bun scripts/mcp-eval/legacy-smoke.ts`

Before each prompt (held-out ones too) the run compares the Ready leads with the seed's and stops when they differ (the seed drifted). After the prompts it replays the last `save_drafts` call any prompt made; every item must answer unchanged.

Transcripts and the table go to `.scratch/7a/eval/<run-id>/`. Reseed a fresh database before each full run: the checks read rows written since the run started.
