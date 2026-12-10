# Operating willy

## Configuration

### Worker variables

The worker reads these environment variables. Run it from the same version as the API.

| Variable                                                 | Default                  | Meaning                                                                                                                                                                                                                                                            |
| -------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `WILLY_API_URL`                                          | `http://127.0.0.1:8787`  | Base URL of the API                                                                                                                                                                                                                                                |
| `WILLY_WORKER_TOKEN`                                     | from `.env.local`        | The token `bun run dev` writes to `.env.local`                                                                                                                                                                                                                     |
| `WILLY_CAPABILITIES`                                     | empty                    | Comma-separated extra capabilities to offer, beyond the job types it handles                                                                                                                                                                                       |
| `WILLY_WORKER_DETERMINISTIC_MAX_PARALLEL`                | `10`                     | Jobs run at once that need only local tools or the network; `-1` unlimited (runs as 500), `0` off                                                                                                                                                                  |
| `WILLY_WORKER_LOCAL_LLM_MAX_PARALLEL`                    | `1`                      | Jobs run at once on a local model (Ollama); `-1` unlimited (runs as 500), `0` off                                                                                                                                                                                  |
| `WILLY_WORKER_REMOTE_LLM_MAX_PARALLEL`                   | `2`                      | Jobs run at once on a remote model provider; `-1` unlimited (runs as 500), `0` off                                                                                                                                                                                 |
| `WILLY_WORKER_METERED_API_MAX_PARALLEL`                  | `4`                      | Jobs run at once against a keyed API (such as `cred:github`); `-1` unlimited (runs as 500), `0` off                                                                                                                                                                |
| `WILLY_BUILD_VERSION`                                    | the package version      | Build version the worker sends when it identifies                                                                                                                                                                                                                  |
| `WILLY_OLLAMA_URL`                                       | `http://127.0.0.1:11434` | Base URL of Ollama, for local models                                                                                                                                                                                                                               |
| `WILLY_DEEPSEEK_API_TOKEN`                               | unset                    | DeepSeek API key; one key serves both search and models. The worker searches the web with DeepSeek first when set, and on Tavily when DeepSeek's balance, rate limit or key fails or it is down for a minute, and offers DeepSeek's models ([DeepSeek](#deepseek)) |
| `WILLY_DEEPSEEK_SEARCH_RPM`, `WILLY_DEEPSEEK_SEARCH_RPD` | no limit                 | DeepSeek searches this worker starts at most per minute and per day (until midnight UTC)                                                                                                                                                                           |
| `WILLY_DEEPSEEK_RPM`, `WILLY_DEEPSEEK_RPD`               | no limit                 | DeepSeek model calls (fits, facts, research, traits) this worker starts at most per minute and per day (until midnight UTC)                                                                                                                                        |
| `WILLY_TAVILY_API_TOKEN`                                 | unset                    | Tavily API key; the worker runs web search steps when it or the DeepSeek key is set                                                                                                                                                                                |
| `WILLY_TAVILY_RPM`, `WILLY_TAVILY_RPD`                   | no limit                 | Tavily searches this worker starts at most per minute and per day (until local midnight)                                                                                                                                                                           |
| `WILLY_GEMINI_API_TOKEN`                                 | unset                    | Gemini API key; the worker offers its Gemini models only when it is set                                                                                                                                                                                            |
| `WILLY_GEMINI_RPM`, `WILLY_GEMINI_RPD`                   | no limit                 | Gemini calls this worker starts at most per minute and per day (until midnight Pacific)                                                                                                                                                                            |
| `WILLY_ANTHROPIC_API_TOKEN`                              | unset                    | Anthropic API key; the worker offers Anthropic's models only when it is set ([Anthropic](#anthropic))                                                                                                                                                              |
| `WILLY_ANTHROPIC_RPM`, `WILLY_ANTHROPIC_RPD`             | no limit                 | Anthropic calls this worker starts at most per minute and per day (until midnight UTC)                                                                                                                                                                             |
| `WILLY_OPENAI_BASE_URL`                                  | unset                    | Base URL of an OpenAI-compatible API such as `https://openrouter.ai/api/v1`; set together with the key                                                                                                                                                             |
| `WILLY_OPENAI_API_TOKEN`                                 | unset                    | API key of that endpoint; set together with the base URL                                                                                                                                                                                                           |
| `WILLY_OPENAI_RPM`, `WILLY_OPENAI_RPD`                   | no limit                 | Calls this worker starts at most per minute and per day (until midnight UTC)                                                                                                                                                                                       |
| `WILLY_WORKER_EMBED`                                     | unset                    | `1` loads the embedding model and offers `embed_texts` (see [Industries](pipeline.md#industries)); only `0` or `1` allowed                                                                                                                                         |
| `WILLY_WORKER_CACHE_DIR`                                 | `$XDG_CACHE_HOME/willy`  | Where the embedding model is stored (`~/.cache/willy` when `XDG_CACHE_HOME` is unset)                                                                                                                                                                              |
| `WILLY_LOG_LEVEL`                                        | `info`                   | `error`, `warn`, `info` or `debug`; `debug` logs every claim, heartbeat and result                                                                                                                                                                                 |

- `WILLY_WORKER_*_MAX_PARALLEL` set how many jobs each kind of work runs at once on one worker. `-1` is unlimited (runs as 500), `0` turns the kind off.
- The worker's lanes are the four kinds above: local tools or network, local model (Ollama), remote model, and keyed API.

### Several workers

- `bun run workers -- -n <count>` runs `count` workers (1 to 16, default 2) against `WILLY_API_URL` with `WILLY_WORKER_TOKEN`, restarting one that crashes and all of them when the worker sources change.
- The first Ctrl-C (or SIGTERM) stops every worker as described under Worker sessions and exits once all have; a second one kills them.
- Each worker has all four lanes, so `count` workers run `count` times every `WILLY_WORKER_*_MAX_PARALLEL`. That includes Ollama's local model lane and memory: about 1 GB per worker, more with `WILLY_WORKER_EMBED`.
- To get more concurrency cheaply, raise `WILLY_WORKER_*_MAX_PARALLEL` on one worker first.

### API variables

- `WILLY_PORT` (default `8787`): the port the API listens on. Point `WILLY_API_URL` of workers and `VITE_WILLY_API_URL` of a built dashboard at it too.
- `WILLY_HOST` (default `127.0.0.1`): set `0.0.0.0` to make the API reachable. Expose it only on a trusted network, or through a tunnel or VPN.
- `WILLY_WEB_ORIGIN` (default `http://127.0.0.1:5173`): the one origin the dashboard is opened at, exactly as in the browser's address bar. `http://localhost:5173` is a different origin from the default. It sets:
  - the API's CORS rule;
  - the `Origin` every dashboard write must carry (any other gets 403 `forbidden_origin`);
  - the setup link the API logs;
  - the session cookie's `Secure` flag and name (`__Host-willy_session` when the origin is `https:`);
  - the CORS rule `bun run storage:up` sets on the local bucket (run it again after changing the variable).
- `VITE_WILLY_API_URL` (default `http://127.0.0.1:8787`): the API a dashboard built with `bun run web:build` calls. It must point at the same API.
- `WILLY_ALLOWED_HOSTS`: the dashboard and API answer only to `127.0.0.1`, `localhost`, `[::1]` and `WILLY_HOST` (unless it is `0.0.0.0`); any other `Host` gets 403 `forbidden_host`. To use another name, list it comma-separated, as `host` (any port) or `host:port`, for example `WILLY_ALLOWED_HOSTS=willy.lan,192.168.1.5:8787`. Worker routes need only their token, so workers can use any hostname.
- The session is a cookie, so the dashboard and the API must be served from the same site.

### Who can reach what

- The dashboard needs a signed-in session.
- Worker routes open with a worker token.
- `GET /health`, `GET /openapi.json`, `/auth/status`, `/auth/setup`, `/auth/login`, `/auth/logout` (and `GET /metrics` when enabled) are open to everyone.
- `/mcp` needs a personal MCP token (see [Drafting with your assistant](assistant.md)).

### Worker sessions

- A worker token only authenticates. Each worker process opens its own session, and several processes can share one token.
- A session lives about two minutes past its last heartbeat. A clean stop gives running jobs 30 seconds to finish, releases the rest back to the queue without using an attempt, and closes the session; if a process dies, its jobs return to the queue with an attempt used.
- System lists only live sessions. Revoking a token ends its sessions at once.
- A fit's prompt is built by the API when a worker claims it, so a worker needs no prompt of its own. A fit whose prompt no longer matches when its result arrives is released.

## Accounts

- Everyone with an account has equal rights.
- In Settings, Account and team, any user can add a teammate (name, email and an initial password, passed on outside willy), disable or re-enable a teammate and set a new password for one.
- Nobody can disable or reset themselves there, and accounts are never deleted.
- Disabling or resetting ends that person's sessions at once. Changing your own password ends your other sessions.
- Sessions last 30 days and are renewed while in use.

A locked-out user gets a new password from the machine that runs the API:

```sh
bun run user:password -- <email>
```

It prints the new password once, ends that user's sessions and refuses a disabled user.

## Exporting companies

```sh
bun run companies:export -- --out companies.csv
```

It writes every company as `name,domain` CSV (a header row, RFC 4180 quoting, domain order) in a read-only
transaction against `DATABASE_URL`, and prints the row count. The Manual source's Add many reads the file back; it
takes at most 500 domains at once, so a longer file goes in parts (`split -l 500`).

## Object storage

Attachments go to an S3-compatible object store. Without one, entries stay text-only.

### Local

`bun run dev` starts the local store (Garage, in Docker) through `bun run storage:up`. Start it only that way, never with a bare `docker compose up`. The command:

- generates the keys and writes the `WILLY_S3_*` values to `.env.local` (gitignored, mode 0600);
- creates the bucket and sets its CORS rule for the dashboard origin.

To remove the store and its data:

```sh
docker compose --profile storage down -v
```

After changing `WILLY_S3_PORT`, update `WILLY_S3_ENDPOINT` in `.env.local` to match; the endpoint is not rewritten for you.

### In production

Point the API at any S3-compatible store with these variables:

| Variable                                               | Meaning                                                                                                                 |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `WILLY_S3_ENDPOINT`                                    | Endpoint browsers reach (presigned URLs), and the API unless `WILLY_S3_INTERNAL_ENDPOINT` is set                        |
| `WILLY_S3_REGION`                                      | Region (default `garage`)                                                                                               |
| `WILLY_S3_BUCKET`                                      | Bucket for attachments                                                                                                  |
| `WILLY_S3_ACCESS_KEY_ID`, `WILLY_S3_SECRET_ACCESS_KEY` | A key with read, write and delete on that bucket                                                                        |
| `WILLY_S3_VIRTUAL_HOSTED`                              | `1` for providers that want bucket-in-host URLs                                                                         |
| `WILLY_S3_INTERNAL_ENDPOINT`                           | Endpoint the API itself calls, when it reaches the store at another address than browsers (default `WILLY_S3_ENDPOINT`) |

Without the endpoint, bucket and both keys the API runs without attachments. Set up the store with:

- a private bucket, with a key limited to it;
- an endpoint the users' browsers can reach, over https when the dashboard is served over https;
- a CORS rule on the bucket that allows `PUT` from the dashboard's origin.

Hetzner Object Storage, for example: endpoint `https://<location>.your-objectstorage.com`, the location (for example `fsn1`) as the region, and `WILLY_S3_VIRTUAL_HOSTED=1`.

An upload URL lets whoever holds it write an object of any size and type at that one key for 10 minutes. It goes only to the signed-in user who asked for it, and the size is checked on the stored object when the entry is written. `WILLY_S3_RPC_SECRET`, `WILLY_S3_ADMIN_TOKEN` and `WILLY_S3_ADMIN_PORT` configure only the local Garage.

## NATS

NATS pushes live updates to the dashboard. `bun run nats:up` starts the local server (in Docker, memory only) the same way `storage:up` starts the object store. Start it only that way, never with a bare `docker compose up`; stop it with `docker compose --profile nats stop`. The command:

- generates the operator and account keys in `nats/keys/` (gitignored, mode 0600) and writes `nats/nats.conf`;
- adds `WILLY_NATS_URL`, `WILLY_NATS_WS_URL`, `WILLY_NATS_SIGNING_SEED` and `WILLY_NATS_ACCOUNT` to `.env.local`;
- waits until the server reports healthy.

| Port                                                | Default |
| --------------------------------------------------- | ------- |
| Client (`WILLY_NATS_PORT`)                          | 55436   |
| WebSocket (`WILLY_NATS_WS_PORT`)                    | 55437   |
| Monitoring, health only (`WILLY_NATS_MONITOR_PORT`) | 55438   |

- The WebSocket listener accepts only `WILLY_WEB_ORIGIN`. A rerun restarts NATS when its keys or `WILLY_WEB_ORIGIN` changed.
- After changing a port, update `WILLY_NATS_URL` or `WILLY_NATS_WS_URL` in `.env.local` to match; they are not rewritten for you.
- Keep the client and monitoring ports off the network.

### Browser tokens

- The dashboard connects over a WebSocket at `WILLY_NATS_WS_URL`.
- The API hands each signed-in browser a subscribe-only token in an `httpOnly` cookie, valid for 24 hours. The dashboard asks for a new one when under an hour is left.
- Signing out or disabling a user does not revoke a token already issued; it expires 24 hours after it was issued.

### Rotating keys

Run `bun run nats:up --force`, then restart the API and the background worker so they sign with the new key. NATS restarts, every open tab loses its connection, asks for a new token and reconnects.

### Serving over https

The WebSocket must be https too, on the API's host name: the cookie belongs to that host, so a separate host for NATS gets no cookie and is refused.

- Proxy `wss://<api host>/nats` to NATS's WebSocket port on loopback (`127.0.0.1:55437`, or `WILLY_NATS_WS_PORT`), which speaks plain `ws`; the proxy terminates TLS.
- The proxy must upgrade the connection and pass the browser's `Origin` header through unchanged.

For nginx, inside the API's `server` block:

```nginx
location /nats {
  proxy_pass http://127.0.0.1:55437;
  proxy_http_version 1.1;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
  proxy_set_header Origin $http_origin;
  proxy_read_timeout 120s;
}
```

Then:

1. Set `WILLY_NATS_WS_URL=wss://<api host>/nats`.
2. Set an https `WILLY_WEB_ORIGIN`.
3. Rerun `bun run nats:up` (it rewrites the allowed origin and renames the cookie to `__Host-willy_nats`).
4. Restart the API.

## Background worker

`bun run background` (started by `bun run dev`) keeps open pages current: it publishes changes to the browsers that show them.

- It reads `DATABASE_URL` and the `WILLY_NATS_*` variables like the API, serves no HTTP and exits with an error when NATS is not configured.
- When it starts or reconnects to NATS, open pages reload what they show.
- A page shows Live while it is connected to a running background worker. Stopping the worker turns the indicator to Not live within 30 seconds; it turns Live again once the worker is back.
- Without the background worker, or without NATS, pages update when you return to them.
- Restart it with the API so both run the same build.

## Logs and metrics

- The API, the background worker and the worker log JSON, one record per line.
- `WILLY_LOG_LEVEL` sets the level (default `info`); `WILLY_LOG_FORMAT=pretty` prints readable lines for the terminal.
- At start the worker reports a warning for each enrichment tool it did not find and each model provider that is unreachable or lists no models. They appear under System, Issues.
- Set `WILLY_METRICS=1` on the API to serve Prometheus metrics at `GET /metrics`:

| Metric                                                                                                                                                               | Counts                                                                    |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `willy_http_requests_total`, `willy_http_request_duration_seconds`                                                                                                   | HTTP requests and their duration                                          |
| `willy_jobs_finished_total`, `willy_jobs`                                                                                                                            | Jobs finished and in the queue                                            |
| `willy_lead_transitions_total`, `willy_issues_recorded_total`                                                                                                        | Lead moves and issues raised                                              |
| `willy_sign_ins_total` (by outcome), `willy_sessions`                                                                                                                | Sign-ins, and sessions not yet expired                                    |
| `willy_entries_total` (created or deleted), `willy_attachments` (by state), `willy_attachment_objects_deleted_total` (deleted or failed)                             | Entries and attachments                                                   |
| `willy_worker_sessions`, `willy_worker_sessions_ended_total` (by reason), `willy_worker_protocol_rejections_total` (by reason)                                       | Live worker sessions, how they ended, rejected worker requests            |
| `willy_live_refresh_requests_total` (by result)                                                                                                                      | Refresh requests sent to NATS or dropped                                  |
| `willy_facts_found_total` (by kind and provider), `willy_tender_notices_total` (by source and outcome), `willy_cloud_ranges_refresh_total` (by provider and outcome) | Facts added, tender records of source runs, cloud range refreshes applied |

## Worker tools

`mise install` pins the tools the worker's enrichment steps use, and prepares the trafilatura environment:

- `httpx`, `dnsx` and `subfinder` (ProjectDiscovery);
- `uv`, for `tools/trafilatura`, a small Python project behind the `willy-trafilatura` launcher in `tools/bin` (on `PATH` through mise).

At start the worker checks which of them run and offers `tool:<name>` for each, `cred:github` when `WILLY_GITHUB_TOKEN` is set, and `net`. A step whose tool is missing on the worker stays queued until a worker that has it claims it. A GitHub rate limit pauses `cred:github` on that worker until GitHub's reset, and a rejected token pauses it the same way.

## End-of-life data

For the products it detects, the worker calls `https://endoflife.date/api/v1/products/{product}` and caches each answer for 24 hours; a 429 pauses all such requests until its `Retry-After`. The data is MIT-licensed and credited to endoflife.date.

## Ollama

Fits run on the Fit model chosen in Settings, Ranking and LLM: an Ollama model on a worker that reaches Ollama, or a Gemini, DeepSeek, Anthropic or OpenAI-compatible model in the remote lane (`WILLY_WORKER_REMOTE_LLM_MAX_PARALLEL`). A fit also waits for the company's local facts steps, which run on the facts model, so willy needs a worker that offers it. The facts model can be any of the same providers. Settings chooses each model from the models connected workers offer. Moving fits off Ollama keeps the facts model it had.

- The worker finds it at `WILLY_OLLAMA_URL` (default `http://127.0.0.1:11434`) and offers `llm:ollama:<model>` for every installed model.
- It discovers models when it starts: restart it after pulling a model (`ollama pull qwen3:32b`). Until then fits for that model wait in the backlog.
- Choose the Fit model in Settings, Ranking and LLM. While fits are queued and no live worker offers it, that tab shows "N fits waiting — no active worker offers <model>".
- A worker runs at most `WILLY_WORKER_LOCAL_LLM_MAX_PARALLEL` fits on Ollama at once (default 1); other jobs keep running.
- A model change applies from the next fit a worker picks up; queued fits are not rewritten.
- Requests use a 16384-token context and `keep_alive` 30m, so the model stays loaded between fits.
- `qwen3:32b` at that context runs 100% on a 24 GB GPU and a fit takes about a minute. At 20480 it spills partly to CPU, so the context is not raised. On a smaller GPU use a smaller model.

For the guidance fragment added to the fit prompt, see [Qualify & rank](pipeline.md#qualify--rank).

## DeepSeek

With `WILLY_DEEPSEEK_API_TOKEN` the worker lists DeepSeek's models at start and offers `llm:deepseek:<model>` for each, and `llm:deepseek:deepseek-flash:search` beside `deepseek-flash` when DeepSeek lists it. Settings, Ranking and LLM lists the models as `model · DeepSeek`, and the searching ones under Research model. Restart the worker after DeepSeek adds a model.

- Answers use JSON mode. A blank answer that stopped normally is asked for once more before the call fails.
- A research call asks the model, with thinking on and DeepSeek's web search tool, for a brief with cited sources: inline links (opened by `[` or `【`) and the answer's `url_citation` annotations, each marked at the end of the text it supports. The worker numbers each distinct `http` or `https` URL as `[wN]` by first appearance (up to 20 sources) and keeps the sentence of its first citation. Research waits up to 5 minutes. A blank brief or one without sources is asked for once more, with the usage of both answers summed, then fails as an empty brief, which ends the job without a second try; that failure logs the model and summed token counts at debug. A 503 means DeepSeek is overloaded and stops offering its models as for any call. A timeout or another 5xx fails the call without stopping DeepSeek's offer; quota answers act as for any call.
- A 429, 502-504 or a timeout, or the `WILLY_DEEPSEEK_RPM`/`RPD` limit, stops offering DeepSeek's models until it resets (`llm:deepseek`); web search keeps its own limits. A 402 means the balance ran out: the models stay unoffered until the account is topped up, and the job's last error shows DeepSeek's message. A rejected key files a worker Issue.

## OpenAI-compatible endpoints

A worker can offer the models of one OpenAI-compatible API (`WILLY_OPENAI_BASE_URL` and `WILLY_OPENAI_API_TOKEN`). These models never research; DeepSeek has its own entry ([DeepSeek](#deepseek)).

- The worker lists the endpoint's models at start and offers `llm:openai:<model>` for each name that is lower case without `:` or `/` (on most aggregators that is none). Restart the worker after the endpoint adds or drops a model.
- Answers use JSON mode.
- A blank answer that stopped normally is asked for once more before the call fails.
- A 429, 502-504 or a timeout, or the RPM/RPD limit, stops offering the endpoint until it resets. A 402 means the provider balance ran out: the endpoint stays unoffered until the account is topped up, and the job's last error shows the provider's message. A rejected key files a worker Issue. A model the endpoint no longer has stops being offered for a while and files an Issue.
- RPM and RPD count per worker process: two workers on one key each get the full limit, and a restart resets the count.
- Workers on different endpoints that offer the same model name are treated as one model.
- Spending is capped in the provider's own billing console, not by willy.
- A worker whose `WILLY_OPENAI_BASE_URL` is on `api.deepseek.com` logs a warning at start naming `WILLY_DEEPSEEK_API_TOKEN`, which offers DeepSeek's models.

## Anthropic

With `WILLY_ANTHROPIC_API_TOKEN` the worker lists Anthropic's models at start and offers `llm:anthropic:<model>` for each that supports structured outputs, and `llm:anthropic:<model>:search` beside `claude-opus-5-5` and `claude-sonnet-5-5` (their dated ids included). Settings, Ranking and LLM lists the searching ones under Research model. Restart the worker after Anthropic adds a model.

- Answers use structured outputs with the request's JSON Schema; the system prompt is cached.
- A research call asks the model, with its default thinking and Anthropic's web search tool (at most 8 searches), for a brief. The brief is the text after the model's last search or tool result; each web search citation on it becomes a source, numbered `[wN]` as for DeepSeek. A turn the API pauses is resumed as it stands, up to three times; after that the answer so far is the brief. A brief cut at the output limit keeps its citations. A brief without sources is asked for once more, with the usage of both answers summed (cache reads and writes count as prompt tokens), then fails as an empty brief, which ends the job without a second try. A company whose research never finds a source therefore costs at most two research answers a day, each of up to four requests and 8 searches, on at most four days: the first attempt and three daily retries. A refusal fails the call. A 529 means Anthropic is overloaded and stops offering its models as for any call. A timeout, a dropped connection or another 5xx fails the call without stopping Anthropic's offer; other answers act as for any call.
- A 429, a 500, 502, 503, 504 or 529, a dropped connection or a timeout, or the `WILLY_ANTHROPIC_RPM`/`RPD` limit, stops offering Anthropic's models until it resets (`llm:anthropic`). A 429 waits for its `retry-after`, else for the reset of the exhausted rate limit.
- A 429 for the monthly spend cap stops offering the models with the reason "monthly spend cap" until access resumes. A 402 is a billing problem: the models stay unoffered, and the job's last error shows Anthropic's message. A 400 whose message mentions the credit balance is treated as no credit too: the models stay unoffered with the reason "credit balance too low".
- A 403 or 404 for one model stops offering only that model for a while. A rejected key files a worker Issue.
- Other answers, such as any other 400 or a 413, fail the job with Anthropic's message, without the key and cut to 200 characters.
- RPM and RPD count per worker process: two workers on one key each get the full limit, and a restart resets the count.
- The worker passes the key itself and ignores `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL` and `ANTHROPIC_LOG`. The SDK still adds the headers in `ANTHROPIC_CUSTOM_HEADERS` to every request, after the key, so an `Authorization` or `x-api-key` line there replaces or adds to it: leave `ANTHROPIC_CUSTOM_HEADERS` unset in the worker's environment. A worker with the Anthropic key logs a warning at start when it is set.

## Gemini

With `WILLY_GEMINI_API_TOKEN` the worker lists Gemini's models at start and offers `llm:gemini:<model>` for each that generates content, and `llm:gemini` for jobs queued under that name. Restart the worker after Google adds a model.

- A quota answer or the RPM/RPD limit pauses every Gemini model of the worker until it resets.
- A rejected key files a worker Issue.

## Upgrading

- The API applies its database migrations when it starts. Stop the old API before you start the new one: an old API still serving during a migration can write what the new schema no longer expects, and two APIs starting together run the same migration twice.
- Workers can keep running while the API is replaced, but restart them, the background worker included, with the API: a worker on the old version claims no web search.
- Industry tags need a worker started with `WILLY_WORKER_EMBED=1`, which downloads a model on first use (see [Industries](pipeline.md#industries)).
- A set-up that reached DeepSeek through `WILLY_OPENAI_BASE_URL` and `WILLY_OPENAI_API_TOKEN` sets `WILLY_DEEPSEEK_API_TOKEN` to the same key before it restarts its workers. On upgrade, stored settings naming a `deepseek-*` model on the OpenAI-compatible entry, and the queued and running jobs on one, move to DeepSeek; a worker without the DeepSeek key offers none of them, so queued research and traits steps waiting for DeepSeek are ended as no worker. Such a worker warns at start until it has the DeepSeek key. Stop the workers before starting the new API, and start them once it is up: a worker that opens a session on the new API before its restart, or whose DeepSeek model list is slow at start, offers no DeepSeek research, and queued research and traits are ended (research is queued again at the next hourly pass, traits a day later).
- On upgrade, a saved remote facts model is dropped; the Facts model reads the web search pages instead, and queued or running remote search reads are ended so they hold no fits. What they found earlier still counts, ranked with the Facts model's own reading of the search pages, and is shown as "Web search + Facts model".
- Companies that existed before an upgrade are re-crawled and looked up by a daily step, 200 a day, until none are left. Nothing needs to be run.

Two migrations create Postgres extensions:

| Extension                    | Used for                       | Command, outside the bundled image               |
| ---------------------------- | ------------------------------ | ------------------------------------------------ |
| `vector` (pgvector)          | Industry tags                  | `CREATE EXTENSION vector;` in the willy database |
| `pg_trgm` (Postgres contrib) | Lead-name suggestions over MCP | `CREATE EXTENSION pg_trgm;`                      |

The bundled Postgres image has pgvector and its role is a superuser. On any other Postgres, install pgvector and either run the API as a role allowed to create the extensions or create them once as a superuser before the upgrade.
