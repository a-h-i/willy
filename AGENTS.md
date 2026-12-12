# AGENTS.md

willy is a local AI SDR: companies come in through source pipelines or the Manual add, pipelines (versioned graphs people
edit in the dashboard) enrich them, judge their fit and write readiness, and people work the Ready board and draft
outreach with their own assistant over MCP. A Bun monorepo: `shared` (schemas, node definitions and pure logic), `api`
(Hono, Drizzle, Postgres, the engine, the job queue, the MCP server), `harness` (worker runtime: claim, lease, lanes,
connectors, tools), `worker` (the harness with willy's tools and config), `web` (React). Words willy uses are defined in
[GLOSSARY.md](GLOSSARY.md).

## Where to look

| To work on or understand                                     | Read                                                       | Code                                                                               |
| ------------------------------------------------------------ | ---------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Install, run, first run                                      | [README](README.md)                                        | `scripts/dev.ts` (repo root)                                                       |
| Container images, the compose file, the Helm chart           | [docs/deploy.md](docs/deploy.md)                           | `Dockerfile`, `deploy/` (repo root), `api/src/deploy/`                             |
| Env vars, accounts, storage, NATS, workers, Ollama, upgrades | [docs/operating.md](docs/operating.md)                     | `api/src/config.ts`, `worker/src/config.ts`                                        |
| The engine: pipelines, versions, runs, triggers, the view    | [docs/pipeline.md](docs/pipeline.md#engine)                | `api/src/engine/`, `shared/src/engine/`                                            |
| Node types and their settings                                | [docs/pipeline.md](docs/pipeline.md#engine)                | `shared/src/nodes/`, `api/src/engine/nodes/`, `api/src/pipelines/nodes/`           |
| Default pipelines (seeds)                                    | [docs/pipeline.md](docs/pipeline.md#default-pipelines)     | `api/src/pipelines/seeds.ts`, `api/src/engine/seed.ts`                             |
| Source pipelines, the Manual add, admission, found by        | [docs/pipeline.md](docs/pipeline.md#source-pipelines)      | `api/src/companies/`, `worker/src/plugins/sources/`, `web/src/settings/companies/` |
| Worker tools and model connectors                            | [docs/operating.md](docs/operating.md#worker-tools)        | `worker/src/plugins/`, `harness/src/connectors/`                                   |
| The harness: claim, lease, lanes, steps                      | [docs/operating.md](docs/operating.md#worker-sessions)     | `harness/src/`, `api/src/workers/`                                                 |
| HTTP tools defined in the app                                | [docs/pipeline.md](docs/pipeline.md#http-tools)            | `api/src/http-tools/`, `harness/src/steps/http-tool.ts`, `web/src/settings/tools/` |
| Contacts                                                     | [docs/pipeline.md](docs/pipeline.md#contacts)              | `api/src/contacts/`, `web/src/lead/contacts/`                                      |
| Services                                                     | [docs/pipeline.md](docs/pipeline.md#services)              | `api/src/services/`                                                                |
| The job queue                                                | [docs/operating.md](docs/operating.md#worker-sessions)     | `api/src/jobs/`                                                                    |
| Board, lead page, offer, insights, system, lifecycle, export | [docs/dashboard.md](docs/dashboard.md)                     | `web/src/`, `api/src/leads/`, `api/src/export/`                                    |
| Readiness and the Ready board                                | [docs/dashboard.md](docs/dashboard.md#ready)               | `api/src/pipelines/nodes/readiness.ts`, `api/src/leads/readiness.ts`               |
| Pipelines page, the editor, a lead's pipeline runs           | [docs/dashboard.md](docs/dashboard.md#pipelines)           | `web/src/pipelines/`, `web/src/lead/runs.tsx`                                      |
| Approvals                                                    | [docs/dashboard.md](docs/dashboard.md#approvals)           | `api/src/engine/nodes/approval.ts`, `web/src/approvals/`                           |
| Broadcast and NATS consumers                                 | [docs/operating.md](docs/operating.md#broadcast-consumers) | `api/src/engine/nodes/broadcast.ts`, `api/src/live/`, `api/src/cli/`               |
| A company's facts, correcting and flagging a finding         | [docs/dashboard.md](docs/dashboard.md#facts)               | `api/src/companies/`, `web/src/lead/facts-card.tsx`                                |
| The MCP server and drafts                                    | [docs/assistant.md](docs/assistant.md)                     | `api/src/mcp/`, `api/src/drafts/`                                                  |
| Scripts, checks, tests, live tests                           | [docs/development.md](docs/development.md)                 |                                                                                    |
| A word willy uses                                            | [GLOSSARY.md](GLOSSARY.md)                                 |                                                                                    |

Code paths are under `packages/`.

## Working in this repo

- Scripts live in `package.json` files. Run each package's tests on its own (`cd packages/<name> && bun run test`),
  against a database of your own: set `TEST_DATABASE_URL`, since parallel runs on one database interfere.
- Done means: every package's tests pass, `bun run lint` is warning-free, `bun run typecheck` and `bun run web:build`
  succeed.
- Migrations come from `bun run db:generate` after a schema change. When two branches both add one, the later branch
  regenerates its own at rebase.

## Code

- Validation rules live in `shared` schemas. The API enforces them and refuses with `{ error, issues }`, each issue
  under its field; the web app runs the same schema live.
- Filter and compute in SQL rather than loading rows into code.
- Every write that changes what a page shows records its live touch (`api/src/live/touch.ts`).
- Comments are one line and describe the code as it is; reasons, history and alternatives go in commit messages.
- The web app uses the theme's tokens and existing components.
- Logs carry ids, never names, emails, tokens or page text. Logs that scale with data go at debug; metrics carry
  counts. A metric's fixed label values are an enum beside the metric.
- Sources reach public data through official APIs and public pages; LinkedIn and X stay out of scraping.

## Tests

- Test behaviour through the public surface against real Postgres: routes, commands, job handlers, rendered pages.
- Each new test is seen red before the code that makes it pass.
- In web tests, a wait for an element to leave asserts on its text
  (`waitFor(() => expect(screen.queryByText("x")?.textContent).toBeUndefined())`): an expect that fails on a DOM
  element prints the whole happy-dom tree and blocks the event loop for seconds.
- Code around a metric or a database constraint gets normal behaviour tests; the metric or constraint itself is not a
  test subject.

## Docs

- Tracked docs describe the product as it is, for a public reader. Plans, decisions and build history live outside
  the repo or in the gitignored `.scratch/`.
- A behaviour change updates the doc that describes it in the same commit.
