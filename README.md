# willy

willy is a local AI SDR for a small consulting team. Pipelines you edit find companies, collect findings about each one, judge its fit for each service you sell and rank it on a board, and your own AI assistant drafts outreach over MCP. You review and send every message by hand.

## Why local

Your services, leads and outreach work stay on your own machine. A dashboard and an API drive pull-based workers that run the pipelines' steps, here or on other machines, with local models through Ollama or remote ones through an API key you choose.

## How it works

```text
source pipeline -> enrich and facts -> research -> fit per service -> Ready board -> drafts with your assistant
```

1. **Pipelines** are graphs you build and edit in the dashboard: triggers, steps, branches, rules, fit and rank nodes, approvals. Saving makes a new version; each run keeps the version it started on.
2. **Sources** find companies: launch lists, job boards, public tenders, or a domain you add by hand.
3. **Findings** are what each step returns about a company (DNS, pages, hosting, hiring, team size, headquarters), every finding a step returns citing the page it came from.
4. **Fit per service**: a model rates each company against each service you sell, citing its findings, and a rank combines the fit with your rules into a readiness score.
5. **The Ready board** lists the companies that pass, best score first. You move leads through contacted, replied, talking, won or lost.
6. **Drafts with your assistant**: your assistant reads a lead over MCP and saves drafts. You edit and send them yourself.

## Screenshots

The pipeline pages are a work in progress.

![The Pipelines page, listing each source and processing pipeline](docs/images/pipelines-list.png)

The Pipelines page lists every pipeline with its version and its runs in flight and waiting.

![A pipeline drawn as a read-only canvas](docs/images/pipeline-canvas.png)

A pipeline's Canvas tab draws its nodes and the wiring between them. This one rates each company against each service, ranks it and checks its readiness.

![The pipeline editor with a Fit node selected](docs/images/pipeline-editor.png)

The editor adds nodes from a palette, wires them, and edits the selected node's settings. Saving makes a new version of the pipeline.

## What you do

- Describe each service you sell under Offer: a pitch, the signals that show a good fit, and the disqualifiers.
- Add companies by hand, or turn on a source pipeline's schedule (or click Run now) and let willy enrich and rate companies in the background.
- Open Pipelines to see where runs are, edit a pipeline in the editor, and decide the approvals that wait for you.
- Work the Ready board from the top: open a lead, read its findings and its fit, correct or flag what is wrong, and move it as you go.
- Ask your assistant for drafts, then review, edit and send them yourself.
- Check the Insights page to see which pipelines and services lead to replies and wins.

## What it needs

- [mise](https://mise.jdx.dev), which installs the pinned Bun version.
- Docker, which runs Postgres (18 or later), the object store and NATS.
- A model for the model steps. The default pipelines name `qwen3:14b` on [Ollama](https://ollama.com) (a 16 GB GPU), then `qwen3:32b` (a 24 GB GPU), Claude Sonnet 5.5 with an Anthropic key, or DeepSeek's flash model with a DeepSeek key; research searches the web with Anthropic or DeepSeek, and on Ollama alone writes its brief from the pages willy read. To use another model (a smaller Ollama model, Gemini, an OpenAI-compatible endpoint), edit the model list of those pipelines' nodes.
- Optional: a DeepSeek or Tavily API key for web search, and a GitHub token for the GitHub step.

## Quick start

To run willy from published images instead, see [Running with containers](docs/deploy.md).

```sh
mise install && bun install && bun run dev
```

This starts Postgres, the object store and NATS, then the API, the background worker and the dashboard, with prefixed output. It runs no job worker: start one in a second terminal with `bun run worker` (or several with `bun run workers -- -n <count>`) from the repository root, so it reads `.env.local`. Ctrl-C stops them all except Postgres, the object store and NATS, which keep running. Stop them with:

- Postgres: `docker compose stop`
- Object store: `docker compose --profile storage stop`
- NATS: `docker compose --profile nats stop`

| What         | Where                             |
| ------------ | --------------------------------- |
| Dashboard    | http://127.0.0.1:5173             |
| API          | http://127.0.0.1:8787             |
| Postgres     | localhost:55433 (`WILLY_DB_PORT`) |
| Object store | 127.0.0.1:55434 (`WILLY_S3_PORT`) |

The local worker's token is written by `bun run dev`, saved in `.env.local` (gitignored) and reused on later runs.

### First run

1. A fresh database has no accounts. The API logs a setup link (`no users yet: finish setup`, with a URL ending in `/?setup=<code>`); open it.
2. Create the first account with a name, an email and a password of 12 to 128 characters. The code is one-time and held in memory, so restarting the API before setup makes a new code and the old link stops working.
3. Sign in and open Offer. willy starts with three example services, active and with a fit node each in Fit and readiness; deactivate the ones you do not sell. For a service you add and activate, open Fit and readiness in Pipelines, Edit, and use Add fit node on the Not fitted line.
4. Start a worker (`bun run worker`); the enrichment steps need the tools `mise install` pins, and the model steps need a model a worker offers.
5. Add companies in Settings, Add companies, or run a source pipeline from Pipelines.

## Upgrading

The API applies its database migrations when it starts: stop the old API before you start the new one. See [Upgrading](docs/operating.md#upgrading).

## Docs

- [Running with containers](docs/deploy.md): the published images and a compose file to run willy without a checkout.
- [Operating willy](docs/operating.md): configuration, accounts, object storage, NATS, logs and metrics, Ollama, upgrading.
- [Pipeline](docs/pipeline.md): the engine and its node types, the default pipelines, tools, findings, contacts and services.
- [Dashboard](docs/dashboard.md): pages, the pipeline editor, approvals, lead lifecycle, facts, export, entries.
- [Drafting with your assistant](docs/assistant.md): connecting an assistant over MCP.
- [Development](docs/development.md): checks and tests.
- [Glossary](GLOSSARY.md): the words willy uses.

## Licence

GPL-3.0-or-later. See [LICENSE](LICENSE).
