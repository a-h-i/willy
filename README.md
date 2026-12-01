# willy

A local AI SDR tool: it keeps your services, leads and outreach work in one place on your own machine.
A dashboard and an API drive pull-based workers that do the jobs, here or on other machines.

## Prerequisites

- [mise](https://mise.jdx.dev) (installs the pinned Bun version)
- Docker (runs Postgres)

## Run

```sh
mise install && bun install && bun run dev
```

This starts Postgres, the API, the dashboard and one local worker, with prefixed output. Ctrl-C stops them all except Postgres, which keeps running; stop it with `docker compose stop`.

| What      | Where                             |
| --------- | --------------------------------- |
| Dashboard | http://127.0.0.1:5173             |
| API       | http://127.0.0.1:8787             |
| Postgres  | localhost:55433 (`WILLY_DB_PORT`) |

The local worker's token is saved in `.env.local` (gitignored) and reused on later runs.

## Extra worker on another machine

Create a worker in the dashboard (Workers) to get a token, then on the other machine:

```sh
WILLY_API_URL=http://<api-host>:8787 WILLY_WORKER_TOKEN=<token> bun run worker
```

The worker reads these environment variables:

| Variable             | Default                  | Meaning                                                                      |
| -------------------- | ------------------------ | ---------------------------------------------------------------------------- |
| `WILLY_API_URL`      | `http://127.0.0.1:8787`  | Base URL of the API                                                          |
| `WILLY_WORKER_TOKEN` | required                 | The token shown when the worker was created                                  |
| `WILLY_CAPABILITIES` | empty                    | Comma-separated extra capabilities to offer, beyond the job types it handles |
| `WILLY_CONCURRENCY`  | `2`                      | Jobs run at once, 1 to 10                                                    |
| `WILLY_OLLAMA_URL`   | `http://127.0.0.1:11434` | Base URL of Ollama, for `qualify_fit` jobs                                   |
| `WILLY_LOG_LEVEL`    | unset                    | `debug` logs every claim, heartbeat and result                               |

Running `bun run worker` from this checkout needs no variables: it picks up the `local` worker's token from `.env.local`.

Run the worker from the same version as the API. Each worker reports the base prompts it runs with (the Workers screen shows them read-only, with their version), and a worker that reports no base prompt for a task gets none of that task's jobs: its fits stay queued until a matching worker claims them.

The API listens on `127.0.0.1` by default; set `WILLY_HOST=0.0.0.0` to make it reachable. The API has no login (only worker routes need a token), so expose it only on a trusted network, or through a tunnel or VPN.

The dashboard routes answer only to the hosts `127.0.0.1`, `localhost`, `[::1]` and `WILLY_HOST` (unless it is `0.0.0.0`), which blocks DNS-rebinding attacks from other websites; any other `Host` gets 403 `forbidden_host`. To open the dashboard or API under another name, list it in `WILLY_ALLOWED_HOSTS`, comma-separated, as `host` (any port) or `host:port`, for example `WILLY_ALLOWED_HOSTS=willy.lan,192.168.1.5:8787`. Worker routes need only their token, so remote workers can use any hostname.

## Worker tools

`mise install` pins the tools (and prepares the trafilatura environment) the worker's enrichment steps use: `httpx`, `dnsx` and `subfinder` (ProjectDiscovery), plus `uv` for `tools/trafilatura`, a small Python project behind the `willy-trafilatura` launcher in `tools/bin` (on `PATH` through mise). At start the worker checks which of them run and offers `tool:<name>` for each, `cred:github` when `WILLY_GITHUB_TOKEN` is set, and `net`. `WILLY_LIVE_TESTS=1 mise exec -- bun run test` (the mise tools must be on `PATH`) also runs a smoke test against the real tools.

## Discover & enrich

Sources find companies; enrichers then fill in their signals (DNS, HTTP, pages, subdomains, GitHub). Every built-in source is seeded disabled. To use one, open Sources in the dashboard, set its limits (for example "max new per run"), enable it and press Run now. Companies and their signals appear under Companies; the Jobs screen shows each enrichment step.

- Tools: `mise install` prepares `httpx`, `dnsx`, `subfinder` and the trafilatura environment (see Worker tools). A step whose tool is missing on the worker stays queued until a worker that has it claims it.
- `WILLY_GITHUB_TOKEN` (optional): a free GitHub personal access token with no scopes (public data only). Set it where the worker runs to enable the github step; without it those jobs stay queued.
- `WILLY_LIVE_TESTS=1 mise exec -- bun run test` (the mise tools must be on `PATH`) also runs opt-in smoke tests against the real tools and sites (the github one needs the token).
- Politeness: the crawler sends an honest User-Agent, obeys `robots.txt`, fetches at most 10 pages per company and makes at most 1 request per second per host.

## Qualify & rank

Each service carries rules (Services, rules editor): a CEL expression over a company's facts and signals, worth points or disqualifying. Rule scores are computed locally for every company and refreshed when its signals change. A company that reaches a service's threshold gets one `qualify_fit` job whose priority is its rule score.

A fit is an LLM judgement of one service against one company's dossier: a 0 to 100 score, a rationale and disqualifiers, each citing signals or pages. Citations that the dossier does not contain are dropped; flagging a cited signal as wrong ("wrong?") lowers the score at once, and the lead shows how many citations hold.

A lead qualifies when a fit's adjusted score (after "wrong?" flags) reaches the ranking cutoff (Ranking section at the bottom of Sources, default 50). The Queue lists qualified and new leads by lead score: the adjusted fit weighted by service priority, region, team size, source and freshness. The weights order leads but never move one across the cutoff. The Queue also counts leads below the cutoff, disqualified by the LLM or passing no service. Re-qualify queues a fresh fit at the head of the line.

### Ollama

Fits run on a worker that can reach Ollama, which the worker finds at `WILLY_OLLAMA_URL` (default `http://127.0.0.1:11434`) and offers as `llm:ollama:<model>` for every installed model. The worker discovers models when it starts, so restart it after pulling a model (`ollama pull qwen3:32b`); until then fits for that model wait in Jobs. Then choose it in the Ranking section at the bottom of Sources. At most one fit runs at a time per worker, while other jobs keep running.

While fits are queued and no active worker both offers the chosen model and reports the qualify base prompt, the Ranking section shows "N fits waiting — no active worker offers <model>".

The qualify guidance fragment (same section, up to 2000 characters) is added to the prompt's instructions, for facts and priorities the fit should weigh, such as your territory or the customers you favour. It counts against the prompt's context, so a long fragment leaves less room for the company's dossier. A fragment that changes how strictly to score shifts this task's scores against the rest of the Queue, since fits already scored keep their scores until re-qualified.

A model or fragment change applies from the next fit a worker picks up; queued fits are not rewritten.

Requests use a 16384-token context and `keep_alive` 30m, so the model stays loaded between fits. `qwen3:32b` at that context runs 100% on a 24 GB GPU and a fit takes about a minute; at 20480 it spills partly to CPU, so the context is not raised. On a smaller GPU use a smaller model.

## Checks

```sh
bun run lint && bun run test
```

## Licence

GPL-3.0-or-later. See [LICENSE](LICENSE).
