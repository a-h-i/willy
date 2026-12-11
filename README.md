# willy

willy is a local AI SDR for a small consulting team. It finds companies, judges their fit for each service you sell, ranks them on a board, and lets your own AI assistant draft outreach over MCP. You review and send every message by hand.

## Why local

Your services, leads and outreach work stay on your own machine, and the models run locally through Ollama. A dashboard and an API drive pull-based workers that do the jobs, here or on other machines.

## How it works

```text
sources -> enrich and facts -> fit per service -> Ready board -> drafts with your assistant
```

1. **Sources** find companies: launch lists, job boards, public tenders, or a domain you add by hand.
2. **Enrich and facts** collect signals about each company (DNS, pages, hosting, hiring) and facts such as team size and headquarters.
3. **Fit per service**: a local model rates each company against each service you sell, citing its evidence.
4. **The Ready board** ranks the companies that pass. You move leads through contacted, replied, talking, won or lost.
5. **Drafts with your assistant**: your assistant reads a lead over MCP and saves drafts. You edit and send them yourself.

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
- Turn on source pipelines and let willy enrich and rate companies in the background.
- Work the Ready board from the top: open a lead, read the evidence and the fit, and move it as you go.
- Ask your assistant for drafts, then review, edit and send them yourself.
- Check the Insights page to see which pipelines, services and signals lead to replies and wins.

## What it needs

- [mise](https://mise.jdx.dev), which installs the pinned Bun version.
- Docker, which runs Postgres (18 or later), the object store and NATS.
- A GPU for the local models (a 24 GB GPU runs `qwen3:32b`; use a smaller model on a smaller one) and [Ollama](https://ollama.com).
- Optional: a Gemini, DeepSeek, Anthropic or OpenAI-compatible API key for remote models, and a DeepSeek or Tavily API key for web search.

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
3. Sign in and add a service under Offer.
4. Add companies in Settings, Add companies.

## Upgrading

The API applies its database migrations when it starts: stop the old API before you start the new one. See [Upgrading](docs/operating.md#upgrading).

## Docs

- [Running with containers](docs/deploy.md): the published images and a compose file to run willy without a checkout.
- [Operating willy](docs/operating.md): configuration, accounts, object storage, NATS, logs and metrics, Ollama, upgrading.
- [Pipeline](docs/pipeline.md): sources, contacts and services; enrichment, qualifying and ranking are being rebuilt.
- [Dashboard](docs/dashboard.md): pages, lead lifecycle, export, entries.
- [Drafting with your assistant](docs/assistant.md): connecting an assistant over MCP.
- [Development](docs/development.md): checks and tests.
- [Glossary](GLOSSARY.md): the words willy uses.

## Licence

GPL-3.0-or-later. See [LICENSE](LICENSE).
