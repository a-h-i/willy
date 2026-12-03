# MCP evaluation

Runs a fixed set of prompts through `claude` against a seeded willy database and checks the outcome.

Run everything from the repository root. Nothing is written to any Claude Code config: `claude` reads `scripts/mcp-eval/mcp.json` only (`--strict-mcp-config`). Each run starts `claude` in a fresh empty temp directory with no built-in tools (`--tools ""`) `--bare` (no CLAUDE.md discovery, no auto-memory, no hooks, no stored credentials) and `--setting-sources project` from that empty directory, with `CLAUDE_CONFIG_DIR` pointing at a fresh temp directory. It reads no repository, seed file, check or personal settings. Auth is `ANTHROPIC_API_KEY` from the environment only; no credentials are copied, and `run.ts` refuses to start without it. The "tokens read" column is characters / 4, an estimate to calibrate once against the API's token counter.

## Steps

1. Create an empty, migrated database whose name is not `willy`, and start the API on it.
2. Seed it (the database must be empty of companies and services, or the seed is refused):
   `WILLY_EVAL_DATABASE_URL=postgres://.../willy_eval bun run mcp-eval:seed`
   This writes `.scratch/7a/eval/seed.json` (mode 0600, holds the token) and prints the token once.
3. See what will run, without running a client:
   `bun run mcp-eval:run -- --dry-run`
   It prints the seed summary (also written to `.scratch/7a/eval/seed-summary.md`), every prompt with its targets and the exact `claude` command.
4. Run it:
   `WILLY_EVAL_URL=http://localhost:PORT WILLY_EVAL_DATABASE_URL=... bun run mcp-eval:run`
   Options: `--only id,id`, `--model`, `--seed`, `--out-dir`, `--held-out file.json` (a JSON array of `{ id, prompt }`, run without a check and judged by reading the transcript).
5. Legacy client smoke: `WILLY_EVAL_URL=... WILLY_EVAL_TOKEN=... bun scripts/mcp-eval/legacy-smoke.ts`

Transcripts and the table go to `.scratch/7a/eval/<run-id>/`. Reseed a fresh database before each full run: the checks read rows written since the run started.
