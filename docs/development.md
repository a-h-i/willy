# Development

## Checks

```sh
bun run lint && bun run test
```

- The tests need Postgres (`TEST_DATABASE_URL`) and a running NATS: after `bun run nats:up`, export its values as `TEST_NATS_URL`, `TEST_NATS_WS_URL`, `TEST_NATS_SIGNING_SEED` and `TEST_NATS_ACCOUNT` (the `WILLY_NATS_*` lines of `.env.local`, renamed).
- Tests that need NATS are skipped when these are unset, and fail when `CI=true`.
- In GitHub Actions, the `gate` job of the CI workflow (`.github/workflows/gate.yml`) is the one required check: it fails when a job it needs fails or is cancelled, and passes when one is skipped, so a job can be turned off with an `if:` condition without blocking merges.
- `WILLY_LIVE_TESTS=1 mise exec -- bun run test` (the mise tools must be on `PATH`) also runs opt-in smoke tests against the real tools and sites. The GitHub one needs `WILLY_GITHUB_TOKEN`; the OpenAI-compatible one needs `WILLY_OPENAI_API_TOKEN` (and optionally `WILLY_OPENAI_BASE_URL`, `WILLY_LIVE_OPENAI_MODEL`, by default the first model the endpoint lists). With `WILLY_DEEPSEEK_API_TOKEN`, `WILLY_GEMINI_API_TOKEN` or `WILLY_ANTHROPIC_API_TOKEN`, the provider ones (in `packages/harness`) list models and run one structured call. With `WILLY_DEEPSEEK_API_TOKEN` or `WILLY_TAVILY_API_TOKEN`, the search ones (in `packages/worker`) run one query.

## Scripts

Run them from the repository root.

| Script                                  | What it does                                                                                                                                                                              |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun run dev`                           | Starts Postgres, the object store and NATS, then the API, the background worker and the dashboard, and writes the local worker token to `.env.local`; it starts no job worker             |
| `bun run worker`                        | One worker, with the `mise` tools on `PATH`; it reads `WILLY_API_URL` and `WILLY_WORKER_TOKEN` ([Worker variables](operating.md#worker-variables))                                        |
| `bun run workers -- -n <count>`         | `count` supervised workers (1 to 16, default 2), restarted when their sources change; Ctrl-C stops them all, a second Ctrl-C kills them ([Several workers](operating.md#several-workers)) |
| `bun run background`                    | The background worker that keeps open pages current ([Background worker](operating.md#background-worker))                                                                                 |
| `bun run web`                           | Only the dashboard's dev server; `bun run web:build` builds it                                                                                                                            |
| `bun run db:up`                         | Starts the Postgres container and waits until it is healthy                                                                                                                               |
| `bun run db:generate`                   | Writes a migration from a change to the schema; commit it with the change                                                                                                                 |
| `bun run storage:up`, `bun run nats:up` | Start the object store and NATS ([Object storage](operating.md#object-storage), [NATS](operating.md#nats))                                                                                |
| `bun run lint`, `bun run format`        | Check the code with Biome; `format` also fixes what it can                                                                                                                                |
| `bun run typecheck`                     | Type-checks every package                                                                                                                                                                 |
| `bun run user:password`                 | Reset an account's password ([Accounts](operating.md#accounts))                                                                                                                           |
| `bun run companies:export`              | Writes every company's name and domain to a CSV ([Exporting companies](operating.md#exporting-companies))                                                                                 |
| `bun run nats:consumer-creds`           | Mints the creds file of a broadcast consumer ([Broadcast consumers](operating.md#broadcast-consumers))                                                                                    |
