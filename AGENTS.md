# AGENTS.md

willy is a local AI SDR: sources find companies, the worker enriches them, a local model fits them per service, and
people work the Ready board and draft outreach with their own assistant over MCP. A Bun monorepo: `shared` (schemas
and pure logic), `api` (Hono, Drizzle, Postgres with pgvector, the job queue, the MCP server), `worker` (pull-based
jobs), `web` (React). Words willy uses are defined in [GLOSSARY.md](GLOSSARY.md).

## Where to look

| To work on or understand                                     | Read                                                         | Code                                                                                           |
| ------------------------------------------------------------ | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| Install, run, first run                                      | [README](README.md)                                          | `scripts/dev.ts`                                                                               |
| Container images, the self-hosting compose file              | [docs/deploy.md](docs/deploy.md)                             | `Dockerfile`, `deploy/` (repo root), `api/src/deploy/`                                         |
| Env vars, accounts, storage, NATS, workers, Ollama, upgrades | [docs/operating.md](docs/operating.md)                       | `api/src/config.ts`, `worker/src/config.ts`                                                    |
| A source, enrichment, signals                                | [docs/pipeline.md](docs/pipeline.md#discover--enrich)        | `worker/src/plugins/`, `shared/src/signals.ts`                                                 |
| Company facts and posts                                      | [docs/pipeline.md](docs/pipeline.md#company-facts-and-posts) | `api/src/flows/facts.ts`, `worker/src/steps/`, `shared/src/facts.ts`                           |
| Contacts and addressees                                      | [docs/pipeline.md](docs/pipeline.md#contacts)                | `api/src/contacts/`, `web/src/lead/contacts/`                                                  |
| Services, rules, fits, ranking                               | [docs/pipeline.md](docs/pipeline.md#qualify--rank)           | `api/src/qualify/`, `shared/src/rules.ts`, `shared/src/cel.ts`, `shared/src/qualify-prompt.ts` |
| The job queue and flows                                      | [docs/pipeline.md](docs/pipeline.md#runs)                    | `api/src/jobs/`, `api/src/flows/`                                                              |
| Board, lead page, offer, insights, system, lifecycle, export | [docs/dashboard.md](docs/dashboard.md)                       | `web/src/`, `api/src/leads/`, `api/src/export/`                                                |
| The MCP server and drafts                                    | [docs/assistant.md](docs/assistant.md)                       | `api/src/mcp/`, `api/src/drafts/`                                                              |
| Scripts, checks, tests, live tests, MCP evals                | [docs/development.md](docs/development.md)                   | `scripts/mcp-eval/`                                                                            |
| A word willy uses                                            | [GLOSSARY.md](GLOSSARY.md)                                   |                                                                                                |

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
- Rules are CEL (`@marcbachmann/cel-js`): `matches()` takes a regex without `(?i)`; lower-case the field instead
  (`s.value.title.lowerAscii().matches("devops")`).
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
