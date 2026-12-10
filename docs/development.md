# Development

## Checks

```sh
bun run lint && bun run test
```

- The tests need Postgres (`TEST_DATABASE_URL`) and a running NATS: after `bun run nats:up`, export its values as `TEST_NATS_URL`, `TEST_NATS_WS_URL`, `TEST_NATS_SIGNING_SEED` and `TEST_NATS_ACCOUNT` (the `WILLY_NATS_*` lines of `.env.local`, renamed).
- Tests that need NATS are skipped when these are unset, and fail when `CI=true`.
- In GitHub Actions, the `gate` job of the CI workflow (`.github/workflows/gate.yml`) is the one required check: it fails when a job it needs fails or is cancelled, and passes when one is skipped, so a job can be turned off with an `if:` condition without blocking merges.
- `WILLY_LIVE_TESTS=1 mise exec -- bun run test` (the mise tools must be on `PATH`) also runs opt-in smoke tests against the real tools and sites. The GitHub one needs `WILLY_GITHUB_TOKEN`; the OpenAI-compatible one needs `WILLY_OPENAI_API_TOKEN` (and optionally `WILLY_OPENAI_BASE_URL`, `WILLY_LIVE_OPENAI_MODEL`, by default the first model the endpoint lists). With `WILLY_DEEPSEEK_API_TOKEN`, one research call on `deepseek-flash` checks that DeepSeek's web search returns a cited brief. With `WILLY_ANTHROPIC_API_TOKEN`, the Anthropic ones list the structured-output models, run one facts call on `claude-haiku-5-5` and one traits call on `claude-sonnet-5-5` with thinking off, run one research call on `claude-sonnet-5-5` with at most 2 searches that must cite at least one `https` source, and send two fits that share a system prompt, the second of which must read the prompt cache.

## Scripts

Run them from the repository root.

| Script                                          | What it does                                                                                                                                                                              |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun run dev`                                   | Starts Postgres, the object store and NATS, then the API, the background worker and the dashboard, and writes the local worker token to `.env.local`; it starts no job worker             |
| `bun run worker`                                | One worker, with the `mise` tools on `PATH`; it reads `WILLY_API_URL` and `WILLY_WORKER_TOKEN` ([Worker variables](operating.md#worker-variables))                                        |
| `bun run workers -- -n <count>`                 | `count` supervised workers (1 to 16, default 2), restarted when their sources change; Ctrl-C stops them all, a second Ctrl-C kills them ([Several workers](operating.md#several-workers)) |
| `bun run background`                            | The background worker that keeps open pages current ([Background worker](operating.md#background-worker))                                                                                 |
| `bun run web`                                   | Only the dashboard's dev server; `bun run web:build` builds it                                                                                                                            |
| `bun run db:up`                                 | Starts the Postgres container and waits until it is healthy                                                                                                                               |
| `bun run db:generate`                           | Writes a migration from a change to the schema; commit it with the change                                                                                                                 |
| `bun run storage:up`, `bun run nats:up`         | Start the object store and NATS ([Object storage](operating.md#object-storage), [NATS](operating.md#nats))                                                                                |
| `bun run lint`, `bun run format`                | Check the code with Biome; `format` also fixes what it can                                                                                                                                |
| `bun run typecheck`                             | Type-checks every package                                                                                                                                                                 |
| `bun run user:password`, `bun run fits:check`   | Reset an account's password ([Accounts](operating.md#accounts)); check stored fits ([Fit history](dashboard.md#fit-history))                                                              |
| `bun run companies:export`                      | Writes every company's name and domain to a CSV ([Exporting companies](operating.md#exporting-companies))                                                                                 |
| `bun run prospects:refresh`                     | Refreshes prospects' signals, facts, fits, runs or contacts ([Refreshing prospects](pipeline.md#refreshing-prospects))                                                                    |
| `bun run mcp-eval:seed`, `bun run mcp-eval:run` | The MCP evaluation, below                                                                                                                                                                 |

## MCP evaluation

The evaluation checks that an assistant can do the real jobs over willy's MCP tools. It runs a fixed set of prompts, such as drafting for the best Ready leads, shortening a draft, adding a service from an existing one, adding a contact and drafting for a lead whose pages hold injected instructions, through the `claude` CLI against a seeded database.

- **What it measures:** after each prompt it checks the rows the assistant wrote, and reports the willy tool calls and the characters read from willy against the prompt's targets (tokens are characters divided by 4, an estimate). Before each prompt it compares the Ready leads with the seed and stops if they differ. After the prompts it replays the last `save_drafts` call, which must answer unchanged.
- **What it isolates:** `claude` reads only `scripts/mcp-eval/mcp.json`, runs in an empty directory with a fresh config directory and has ToolSearch as its only built-in tool, so no personal settings, memory or plugins take part. A run fails as a config fault when ToolSearch or the willy server is missing.

To run it:

1. Create an empty Postgres database, not named `willy`, and seed it: `WILLY_EVAL_DATABASE_URL=postgres://.../willy_eval bun run mcp-eval:seed`. The seed migrates the database, refuses one that holds companies or services, writes a seed file with an MCP token and prints the token once.
2. Start the API on that database.
3. Check the plan without running a client: `bun run mcp-eval:run -- --dry-run`.
4. Run it: `WILLY_EVAL_URL=http://127.0.0.1:8787 WILLY_EVAL_DATABASE_URL=... ANTHROPIC_API_KEY=... bun run mcp-eval:run`. Set the key in your shell, not in a file you commit.

| Variable                  | Meaning                                                                                                              |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `ANTHROPIC_API_KEY`       | The key `claude` runs with; required, because the isolated config directory holds no login                           |
| `WILLY_EVAL_URL`          | Base URL of the API under test (or `--url`)                                                                          |
| `WILLY_EVAL_DATABASE_URL` | The seeded database, for the seed and for the checks                                                                 |
| `WILLY_EVAL_TOKEN`        | The MCP token; `mcp-eval:run` takes it from the seed file, so you set it only for `scripts/mcp-eval/legacy-smoke.ts` |

Options of `mcp-eval:run`: `--only id,id`, `--model`, `--seed`, `--out-dir`, `--run-id` and `--held-out file.json`, a JSON array of `{ id, prompt }` that runs only those prompts with no checks, for you to judge from the transcripts. Transcripts and the results table go to the output directory. Reseed a fresh database before each full run, since the checks read rows written since the run started. [`scripts/mcp-eval/README.md`](../scripts/mcp-eval/README.md) has the details.
