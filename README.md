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

## What you do

- Describe each service you sell under Offer: a pitch, the signals that show a good fit, and the disqualifiers.
- Turn on sources and let willy enrich and rate companies in the background.
- Work the Ready board from the top: open a lead, read the evidence and the fit, and move it as you go.
- Ask your assistant for drafts, then review, edit and send them yourself.
- Check the Insights page to see which sources, services and signals lead to replies and wins.

## What it needs

- [mise](https://mise.jdx.dev), which installs the pinned Bun version.
- Docker, which runs Postgres (18 or later with pgvector; the bundled image has it), the object store and NATS.
- A GPU for the local models (a 24 GB GPU runs `qwen3:32b`; use a smaller model on a smaller one) and [Ollama](https://ollama.com).
- Optional: a Gemini API key, an OpenAI-compatible API key (such as DeepSeek's) and a DeepSeek or Tavily API key, for remote fact lookups and web search.

## Quick start

```sh
mise install && bun install && bun run dev
```

This starts Postgres, the object store and NATS, then the API, the background worker, the dashboard and one local worker, with prefixed output. Ctrl-C stops them all except Postgres, the object store and NATS, which keep running. Stop them with:

- Postgres: `docker compose stop`
- Object store: `docker compose --profile storage stop`
- NATS: `docker compose --profile nats stop`

| What         | Where                             |
| ------------ | --------------------------------- |
| Dashboard    | http://127.0.0.1:5173             |
| API          | http://127.0.0.1:8787             |
| Postgres     | localhost:55433 (`WILLY_DB_PORT`) |
| Object store | 127.0.0.1:55434 (`WILLY_S3_PORT`) |

The local worker's token is saved in `.env.local` (gitignored) and reused on later runs.

### First run

1. A fresh database has no accounts. The API logs a setup link (`no users yet: finish setup`, with a URL ending in `/?setup=<code>`); open it.
2. Create the first account with a name, an email and a password of 12 to 128 characters. The code is one-time and held in memory, so restarting the API before setup makes a new code and the old link stops working.
3. Sign in and add a service under Offer.
4. Enable a source under Settings, Sources and press Run now.
5. Pull a model in Ollama and choose it under Settings, Ranking and LLM.

To browse without running jobs (and without loading a local LLM), run `bun run server`, which starts everything except the worker. Start the worker with `bun run worker` from the repository root when you want it, so it reads `.env.local`.

## Upgrading

The API applies its database migrations when it starts: stop the old API before you start the new one. See [Upgrading](docs/operating.md#upgrading).

## Docs

- [Operating willy](docs/operating.md): configuration, accounts, object storage, NATS, logs and metrics, Ollama, upgrading.
- [Pipeline](docs/pipeline.md): sources, enrichment, facts, qualifying and ranking.
- [Dashboard](docs/dashboard.md): pages, lead lifecycle, fit history, export, entries.
- [Drafting with your assistant](docs/assistant.md): connecting an assistant over MCP.
- [Development](docs/development.md): checks and tests.
- [Glossary](GLOSSARY.md): the words willy uses.

## Licence

GPL-3.0-or-later. See [LICENSE](LICENSE).
