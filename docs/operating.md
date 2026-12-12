# Operating willy

## Configuration

### Worker variables

The worker reads these environment variables. Run it from the same version as the API.

| Variable                                                 | Default                  | Meaning                                                                                                       |
| -------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `WILLY_API_URL`                                          | `http://127.0.0.1:8787`  | Base URL of the API                                                                                           |
| `WILLY_WORKER_TOKEN`                                     | from `.env.local`        | A worker token made in Settings, Worker tokens; `bun run dev` writes one for its local worker to `.env.local` |
| `WILLY_WORKER_DETERMINISTIC_MAX_PARALLEL`                | `10`                     | Jobs run at once that need only local tools or the network; `-1` unlimited (runs as 500), `0` off             |
| `WILLY_WORKER_LOCAL_LLM_MAX_PARALLEL`                    | `1`                      | Jobs run at once on a local model (Ollama); `-1` unlimited (runs as 500), `0` off                             |
| `WILLY_WORKER_REMOTE_LLM_MAX_PARALLEL`                   | `2`                      | Jobs run at once on a remote model provider; `-1` unlimited (runs as 500), `0` off                            |
| `WILLY_WORKER_METERED_API_MAX_PARALLEL`                  | `4`                      | Jobs run at once against a keyed API; `-1` unlimited (runs as 500), `0` off                                   |
| `WILLY_BUILD_VERSION`                                    | the package version      | Build version the worker sends when it identifies                                                             |
| `WILLY_OLLAMA_URL`                                       | `http://127.0.0.1:11434` | Base URL of Ollama, for local models                                                                          |
| `WILLY_DEEPSEEK_API_TOKEN`                               | unset                    | DeepSeek API key; the worker offers DeepSeek's models ([DeepSeek](#deepseek)) and the `web.search` tool       |
| `WILLY_DEEPSEEK_SEARCH_RPM`, `WILLY_DEEPSEEK_SEARCH_RPD` | no limit                 | DeepSeek searches this worker starts at most per minute and per day (until midnight UTC)                      |
| `WILLY_DEEPSEEK_RPM`, `WILLY_DEEPSEEK_RPD`               | no limit                 | DeepSeek model calls this worker starts at most per minute and per day (until midnight UTC)                   |
| `WILLY_TAVILY_API_TOKEN`                                 | unset                    | Tavily API key; the worker offers the `web.search` tool                                                       |
| `WILLY_TAVILY_RPM`, `WILLY_TAVILY_RPD`                   | no limit                 | Tavily searches this worker starts at most per minute and per day (until local midnight)                      |
| `WILLY_GITHUB_TOKEN`                                     | unset                    | GitHub token; the worker offers the `enrich.github` tool only when it is set                                  |
| `WILLY_GEMINI_API_TOKEN`                                 | unset                    | Gemini API key; the worker offers its Gemini models only when it is set                                       |
| `WILLY_GEMINI_RPM`, `WILLY_GEMINI_RPD`                   | no limit                 | Gemini calls this worker starts at most per minute and per day (until midnight Pacific)                       |
| `WILLY_ANTHROPIC_API_TOKEN`                              | unset                    | Anthropic API key; the worker offers Anthropic's models only when it is set ([Anthropic](#anthropic))         |
| `WILLY_ANTHROPIC_RPM`, `WILLY_ANTHROPIC_RPD`             | no limit                 | Anthropic calls this worker starts at most per minute and per day (until midnight UTC)                        |
| `WILLY_OPENAI_BASE_URL`                                  | unset                    | Base URL of an OpenAI-compatible API such as `https://openrouter.ai/api/v1`; set together with the key        |
| `WILLY_OPENAI_API_TOKEN`                                 | unset                    | API key of that endpoint; set together with the base URL                                                      |
| `WILLY_OPENAI_RPM`, `WILLY_OPENAI_RPD`                   | no limit                 | Calls this worker starts at most per minute and per day (until midnight UTC)                                  |
| `WILLY_WORKER_HTTP_TOOLS`                                | unset                    | `1` offers the app's HTTP tools ([HTTP tools](#http-tools)); unset or `0` fetches none                        |
| `WILLY_HTTP_SECRET_<NAME>`                               | unset                    | The value of `{{secret.<NAME>}}` in an HTTP tool; a tool whose secret is unset is not offered                 |
| `WILLY_LOG_LEVEL`                                        | `info`                   | `error`, `warn`, `info` or `debug`; `debug` logs every claim, heartbeat and result                            |

- `WILLY_WORKER_*_MAX_PARALLEL` set how many jobs each kind of work runs at once on one worker. `-1` is unlimited (runs as 500), `0` turns the kind off.
- The worker's lanes are the four kinds above: local tools or network, local model (Ollama), remote model, and keyed API.

### Several workers

- `bun run workers -- -n <count>` runs `count` workers (1 to 16, default 2) against `WILLY_API_URL` with `WILLY_WORKER_TOKEN`, restarting one that crashes and all of them when the worker sources change.
- The first Ctrl-C (or SIGTERM) stops every worker as described under Worker sessions and exits once all have; a second one kills them.
- Each worker has all four lanes, so `count` workers run `count` times every `WILLY_WORKER_*_MAX_PARALLEL`. That includes Ollama's local model lane and memory: about 1 GB per worker.
- To get more concurrency cheaply, raise `WILLY_WORKER_*_MAX_PARALLEL` on one worker first.

### API variables

- `DATABASE_URL` (default `postgres://willy:willy@localhost:55433/willy`): the Postgres database the API, the background worker and the CLI commands use.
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
- `WILLY_OIDC_ISSUER`: the OIDC provider's https issuer URL, exactly as its `.well-known/openid-configuration` states it; unset means no OIDC. See [Sign-in with OIDC](#sign-in-with-oidc) for the rest:
  - `WILLY_OIDC_CLIENT_ID` and `WILLY_OIDC_CLIENT_SECRET`: the client registered at the provider; both are required with an issuer.
  - `WILLY_OIDC_NAME` (default `SSO`): the provider's name on the sign-in button.
  - `WILLY_OIDC_ALLOWED_DOMAINS`: comma-separated email domains allowed to sign in; empty allows all.
  - `WILLY_OIDC_GROUPS_CLAIM` (default `groups`) and `WILLY_OIDC_ALLOWED_GROUPS`: comma-separated groups, one of which the ID token's groups claim must hold; empty skips the check.
  - `WILLY_OIDC_TRUST_EMAIL`: `1` links a sign-in to an existing account by email even when the provider does not mark the email verified.
- `WILLY_PASSWORD_LOGIN` (default `1`): `0` turns password sign-in and the setup link off. The API refuses to start with any other value, or with `0` and no `WILLY_OIDC_ISSUER`.

### Who can reach what

- The dashboard needs a signed-in session.
- Worker routes open with a worker token.
- `GET /health`, `GET /openapi.json`, `/auth/status`, `/auth/setup`, `/auth/login`, `/auth/logout`, `/auth/oidc/start`, `/auth/oidc/callback` (and `GET /metrics` when enabled) are open to everyone.
- `/mcp` needs a personal MCP token (see [Drafting with your assistant](assistant.md)).

### Worker sessions

- A worker token only authenticates. Create one in Settings, Worker tokens (it is shown once) and pass it to the worker as `WILLY_WORKER_TOKEN`; revoke it there. Each worker process opens its own session, and several processes can share one token.
- A session lives about two minutes past its last heartbeat. A clean stop gives running jobs 30 seconds to finish, then aborts the rest: a job that still returns its result reports it, one that fails with its own error reports that failure, the ones that end on the abort go back to the queue without using an attempt, and the session closes; if a process dies, its jobs return to the queue with an attempt used. A [side-effect step](pipeline.md#side-effect-steps) never returns to the queue: it fails with its outcome unknown.
- System lists only live sessions. Revoking a token ends its sessions at once.
- `GET /workers/capabilities` lists every tool and model a session has ever identified with, by capability: `{ capability, kind, tool, live, lastOfferedAt }`, where `kind` is `tool` or `connector` (a model), `tool` is the tool's declaration as last identified (null for a model) and `live` says whether a live session offers it now. An entry stays after its sessions end.
- A worker lists its providers' models when it starts and again every minute. When the models it offers change, it stops claiming, lets running jobs finish and report, closes the session and opens a new one with the new models. A provider it cannot reach keeps the models it had for up to three listings in a row; after that its models are no longer offered until it answers again.
- A step reads `waiting` only when no live session declares what it needs. A worker that pauses a tool or a model after a quota or rate-limit answer still declares it, so a step that needs it reads `queued`, as offered, until the pause ends, though no worker takes it meanwhile.

### Scheduler

Every 30 seconds one API instance (the others skip while it holds the lock) returns expired leases to the queue, ends expired worker sessions and starts the runs of due pipeline schedules (`cron` triggers). A schedule whose run cannot start is recorded on System as a `scheduler` issue, and the other schedules still fire. A schedule runs in the tick that starts it, so an `intake` that reads many candidates (a `condition` scans up to 1 000) delays the rest of that tick, including lease expiry, until it finishes.

## Accounts

- Everyone with an account has equal rights.
- In Settings, Account and team, any user can add a teammate (name, email and an initial password, passed on outside willy), disable or re-enable a teammate and set a new password for one. With password sign-in off, Add user asks for no password, and neither Set password nor Change password is offered.
- Nobody can disable or reset themselves there, and accounts are never deleted.
- Disabling or resetting ends that person's sessions at once. Changing your own password ends your other sessions.
- Sessions last 30 days and are renewed while in use.

A locked-out user gets a new password from the machine that runs the API:

```sh
bun run user:password -- <email>
```

It prints the new password once, ends that user's sessions and refuses a disabled user.

### Sign-in with OIDC

willy signs people in with any OpenID Connect provider through the authorization code flow with PKCE.

- Register willy at the provider as a confidential web client with the redirect URI `<WILLY_WEB_ORIGIN>/api/auth/oidc/callback` and the scopes `openid email profile`. The callback is the API behind the dashboard's `/api`, as the web image serves it; `bun run dev` serves no `/api` on the dashboard's address, so it signs in with passwords.
- A sign-in is the provider's account (issuer and subject). Its email is the `email` claim, else `preferred_username`; one with neither, or with one that is not an email address, is refused (`no_email`).
- The first sign-in of an account creates a willy user with no password, named after the `name` claim. On an install without users, it creates the first user.
- An account whose email belongs to an existing user (one added in Settings, or a password user) is linked to that user only when the provider marks the `email` claim verified or `WILLY_OIDC_TRUST_EMAIL=1`; otherwise it is refused (`email_taken`), never given a second account.
- A user already linked to another account of the same provider is never linked again by email; the sign-in is refused (`email_taken`).
- Without `email_verified` or `WILLY_OIDC_TRUST_EMAIL`, an email that matches no user still gets a new account under that unvouched address, so who can sign in is decided by the provider and the allow-lists.
- `WILLY_OIDC_ALLOWED_DOMAINS` counts only an email the provider verified or the install trusts; any other is refused (`not_allowed`).
- The allow-lists are checked at every sign-in: someone removed from the allowed groups can no longer sign in, though sessions they hold run on until they end or the user is disabled. The groups claim must be in the ID token; a provider that leaves it out, for example for a user in too many groups, gets that user refused.
- With both allow-lists empty, everyone the provider signs in gets an account; on an empty install the first of them is the first user.
- A disabled user is refused (`disabled`).
- With `WILLY_PASSWORD_LOGIN=0`, Add user needs no password: the person's first OIDC sign-in links to that account by email, under the rules above.
- A refused sign-in returns to `/sign-in?error=<code>`: `not_allowed`, `email_taken`, `disabled`, `no_email`, or `failed` for anything else (the provider refused, the sign-in took longer than ten minutes, or the provider could not be reached).
- The sign-in page shows "Sign in with `WILLY_OIDC_NAME`", and the password form below it while password sign-in is on. A refused sign-in shows a sentence for its code there.
- With both on, an install without users starts with Set up, the password path; to make the first user with OIDC, turn password sign-in off.
- Logs name the provider's host and the refusal code, never an email or subject.

## Exporting companies

```sh
bun run companies:export -- --out companies.csv
```

It writes every company as `name,domain` CSV (a header row, RFC 4180 quoting, domain order) in a read-only
transaction against `DATABASE_URL`, and prints the row count. The Manual source's Add many reads the file back with
each company's name; it takes at most 500 domains at once, so a longer file goes in parts (`split -l 500`, keeping the
header row on each part for the names).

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

NATS pushes live updates to the dashboard and carries [broadcasts](#broadcast-consumers) to outside consumers. `bun run nats:up` starts the local server (in Docker, memory only) the same way `storage:up` starts the object store. Start it only that way, never with a bare `docker compose up`; stop it with `docker compose --profile nats stop`. The command:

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

Run `bun run nats:up --force`, then restart the API and the background worker so they sign with the new key. NATS restarts, every open tab loses its connection, asks for a new token and reconnects. Every consumer's creds stop working; mint new ones.

### Broadcast consumers

A pipeline's [`broadcast` nodes](pipeline.md#broadcast-nodes) publish on `broadcast.<subject>`. A program outside willy hears them with a creds file, minted on the machine that runs the API (in the compose stack, `docker compose exec -T api bun run nats:consumer-creds -- --name crm-sync --days 365 > consumer.creds`, without a terminal so the seed is not echoed):

```sh
bun run nats:consumer-creds -- --name crm-sync --days 365 > consumer.creds
```

- The creds let their holder open up to 100 subscriptions to `broadcast.>` and publish nothing, over a standard or a WebSocket connection. `--days` (1 to 3650, 365 when left out) sets when they expire. `--name` (1 to 40 of `a-z`, `0-9`, `_`, `-`) names the NATS user `willy-consumer-<name>` (`willy-consumer` when left out); any other argument is refused.
- The command writes only the creds file to stdout, and to stderr the user's name, public key and expiry: the name and key are how a consumer shows in NATS's connection reports. Note them beside the file.
- They cannot be revoked one by one: they stop working when they expire, or when you [rotate the keys](#rotating-keys), which ends every consumer's creds at once.
- Every consumer hears every broadcast, and a payload may carry lead data (names, domains, findings). Keep the file as secret as a password.
- On the machine that runs NATS from `bun run nats:up`, connect to the client port (`WILLY_NATS_URL`). From elsewhere, and with the compose stack, which publishes no NATS port, connect over the WebSocket at `/nats` behind the dashboard's address (`wss://<host>/nats`, as in `WILLY_NATS_WS_URL`). A client that sends an `Origin` header must send `WILLY_WEB_ORIGIN`.
- A consumer that is not connected misses what is published meanwhile; nothing is kept for it.

For example, with the `nats` CLI: `nats sub --creds consumer.creds --server wss://<host>/nats 'broadcast.>'`.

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
- Each time it opens a session the worker reports a warning for each model provider that is unreachable or lists no models. They appear under System, Issues.
- Set `WILLY_METRICS=1` on the API to serve Prometheus metrics at `GET /metrics`:

| Metric                                                                                                                                   | Counts                                                         |
| ---------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `willy_http_requests_total`, `willy_http_request_duration_seconds`                                                                       | HTTP requests and their duration                               |
| `willy_jobs_finished_total`, `willy_jobs`                                                                                                | Jobs finished and in the queue                                 |
| `willy_lead_transitions_total`, `willy_issues_recorded_total`                                                                            | Lead moves and issues raised                                   |
| `willy_sign_ins_total` (by outcome), `willy_sessions`                                                                                    | Sign-ins, and sessions not yet expired                         |
| `willy_entries_total` (created or deleted), `willy_attachments` (by state), `willy_attachment_objects_deleted_total` (deleted or failed) | Entries and attachments                                        |
| `willy_worker_sessions`, `willy_worker_sessions_ended_total` (by reason), `willy_worker_protocol_rejections_total` (by reason)           | Live worker sessions, how they ended, rejected worker requests |
| `willy_live_refresh_requests_total` (by result)                                                                                          | Refresh requests sent to NATS or dropped                       |
| `willy_broadcasts_total` (by result)                                                                                                     | Broadcasts sent to NATS or dropped                             |

## Worker tools

`mise install` pins the tools the worker's enrichment steps use, and prepares the trafilatura environment:

- `httpx`, `dnsx` and `subfinder` (ProjectDiscovery);
- `uv`, for `tools/trafilatura`, a small Python project behind the `willy-trafilatura` launcher in `tools/bin` (on `PATH` through mise).

A worker offers each tool as the capability `tool:<name>`, in the lane named below. A tool whose need is missing is left out of what the worker offers, and a step that calls it stays queued, its node `waiting` with the capability named, until a worker offers it; the Queue on System and the pipeline's counts show it. At start the worker logs one warning naming each tool it left out and what that tool needs:

| Tool                                                                                               | Needs                                                  | Lane          |
| -------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | ------------- |
| `source.yc`, `.hn`, `.list`, `.ted`, `.uk_fts`, `.uk_cf` ([sources](pipeline.md#source-pipelines)) | nothing                                                | deterministic |
| `enrich.dns`                                                                                       | `dnsx` on `PATH`                                       | deterministic |
| `enrich.http`                                                                                      | `httpx` on `PATH`                                      | deterministic |
| `enrich.pages`, `site.pages`                                                                       | `willy-trafilatura` on `PATH`                          | deterministic |
| `enrich.subdomains`                                                                                | `subfinder`, `dnsx` and `httpx` on `PATH`              | deterministic |
| `enrich.jobs`, `enrich.status`, `facts.wikidata`, `posts.feeds`, `posts.hn`                        | nothing                                                | deterministic |
| `enrich.github`                                                                                    | `WILLY_GITHUB_TOKEN`                                   | keyed API     |
| `web.search`                                                                                       | `WILLY_TAVILY_API_TOKEN` or `WILLY_DEEPSEEK_API_TOKEN` | keyed API     |
| `http.<name>` ([HTTP tools](#http-tools))                                                          | `WILLY_WORKER_HTTP_TOOLS=1` and each secret it names   | keyed API     |

What each returns is in [Tools](pipeline.md#tools).

"Enrich and facts" finishes only when every one of its steps has, and GitHub and Posts start when it does. A worker without `subfinder` therefore holds each company's "Enrich and facts" run, and its subscribers, at `enrich.subdomains` until a worker that has it connects.

## HTTP tools

A worker started with `WILLY_WORKER_HTTP_TOOLS=1` offers the HTTP tools defined in the app (see [HTTP tools](pipeline.md#http-tools)); without it the worker fetches none. Each `{{secret.<NAME>}}` reads the worker's `WILLY_HTTP_SECRET_<NAME>` and no other variable, so a definition cannot read the worker token or a provider key. The API stores secret names only.

- A tool whose secret is unset, or whose stored definition this worker's version refuses, is left out, with one warning naming the tool and what it needs; the warning comes again only when the set of left-out tools changes.
- The worker lists the definitions every minute. When one changes, the worker finishes its running jobs and opens a new session offering the new set; when the list cannot be fetched, it keeps the tools it has.
- In the [compose stack](deploy.md#variables), set `WILLY_WORKER_HTTP_TOOLS=1` in `.env` and put each secret as a `WILLY_HTTP_SECRET_<NAME>=<value>` line in `worker.env` beside the compose file; the worker reads that file when it exists. Recreate the worker (`docker compose --profile worker up -d`) after changing either.
- Requests go wherever a definition's URL points, internal hosts included, and nowhere else: the worker follows no redirect. Whoever runs the worker decides which hosts it can reach and which definitions to trust. The worker's logs carry the tool's name, never the URL, a header or a secret.

## End-of-life data

For the products it detects, the worker calls `https://endoflife.date/api/v1/products/{product}` and caches each answer for 24 hours; a 429 pauses all such requests until its `Retry-After`. The data is MIT-licensed and credited to endoflife.date.

## Model steps and web search

A worker offers a connector for each model it can run, and a `:search` connector (`llm:<provider>:<model>:search`) for the models of a provider that can search the web: Anthropic and DeepSeek. A step on a `:search` connector makes two requests: the model searches the web for the step's prompt, then answers the step's output schema from what it found and the numbered pages it found it on. A search that finds no page fails the attempt, and a finding whose URL is not one of those pages fails it too; URLs compare without scheme, leading `www.`, fragment and trailing slash. A finding map entry with `fromPrompt` replaces that check: the worker drops each item whose URL, or whose quote when the entry maps one, is not in the text the model was given (the prompt, and on a `:search` connector also the search's text and its sources' URLs, titles and quotes; the URL must appear there whole, not as the start of a longer one, and a quote ignores whitespace, case, and typographic quotes and dashes), and the other items and entries still land. An entry that also has `cites`, a pointer to an array in the item whose entries carry a `url`, has the entries whose URL is not in that text removed from the stored value, with every markdown link to them in the item's text (the link's words stay), and fails the attempt when none is left. An entry with `searched` stores the value with `searched`: whether the call searched the web first. The seeded model pipelines name their models in the pipeline's `llm` nodes (see [Model pipelines](pipeline.md#model-pipelines)), so a worker that offers none of them leaves those runs `waiting`; edit the node to name the models you run. The provider sections below say how a worker offers its models.

## Ollama

A worker offers models for model steps; Ollama's are local ([Model steps and web search](#model-steps-and-web-search) covers the steps). The seeded readers, traits and fit nodes name `llm:ollama:qwen3:14b` first, then `llm:ollama:qwen3:32b`: a worker that offers only one of them runs them. On a 24 GB GPU a fit takes about 20 seconds on 14b and several minutes on 32b. An install seeded before 14b became the default keeps its lists until you edit the nodes ([editor](dashboard.md#the-pipeline-editor)).

- The worker finds it at `WILLY_OLLAMA_URL` (default `http://127.0.0.1:11434`) and offers `llm:ollama:<model>` for every installed model that can generate text; embedding-only models are left out. A model whose details Ollama does not return within 2 seconds is offered.
- It lists the models every minute: a pulled model (`ollama pull qwen3:14b`) is offered within a minute, a removed one stops being offered ([Worker sessions](#worker-sessions)).
- A worker runs at most `WILLY_WORKER_LOCAL_LLM_MAX_PARALLEL` jobs on Ollama at once (default 1); other jobs keep running.
- One model call on Ollama may take up to 15 minutes; a longer one fails and its job is retried.
- Requests use a 32768-token context and `keep_alive` 30m, so the model stays loaded between calls.

## DeepSeek

With `WILLY_DEEPSEEK_API_TOKEN` the worker lists DeepSeek's models every minute and offers `llm:deepseek:<model>` for each, and `llm:deepseek:deepseek-flash:search` for the model that searches with `deepseek_web_search` ([web search](#model-steps-and-web-search)).

- Answers use JSON mode. A blank answer that stopped normally is asked for once more before the call fails.
- A 429, 502-504 or a timeout, or the `WILLY_DEEPSEEK_RPM`/`RPD` limit, stops offering DeepSeek's models until it resets (`llm:deepseek`); web search keeps its own limits. A 402 means the balance ran out: the models stay unoffered until the account is topped up, and the job's last error shows DeepSeek's message. A rejected key files a worker Issue.

## OpenAI-compatible endpoints

A worker can offer the models of one OpenAI-compatible API (`WILLY_OPENAI_BASE_URL` and `WILLY_OPENAI_API_TOKEN`). DeepSeek has its own entry ([DeepSeek](#deepseek)).

- The worker lists the endpoint's models every minute and offers `llm:openai:<model>` for each name that is lower case without `:` or `/` (on most aggregators that is none).
- Answers use JSON mode.
- A blank answer that stopped normally is asked for once more before the call fails.
- A 429, 502-504 or a timeout, or the RPM/RPD limit, stops offering the endpoint until it resets. A 402 means the provider balance ran out: the endpoint stays unoffered until the account is topped up, and the job's last error shows the provider's message. A rejected key files a worker Issue. A model the endpoint no longer has stops being offered for a while and files an Issue.
- RPM and RPD count per worker process: two workers on one key each get the full limit, and a restart resets the count.
- Workers on different endpoints that offer the same model name are treated as one model.
- Spending is capped in the provider's own billing console, not by willy.
- A worker whose `WILLY_OPENAI_BASE_URL` is on `api.deepseek.com` logs a warning at start naming `WILLY_DEEPSEEK_API_TOKEN`, which offers DeepSeek's models.

## Anthropic

With `WILLY_ANTHROPIC_API_TOKEN` the worker lists Anthropic's models every minute and offers `llm:anthropic:<model>` for each that supports structured outputs.

- Answers use structured outputs with the request's JSON Schema; the system prompt is cached.
- A 429, a 500, 502, 503, 504 or 529, a dropped connection or a timeout, or the `WILLY_ANTHROPIC_RPM`/`RPD` limit, stops offering Anthropic's models until it resets (`llm:anthropic`). A 429 waits for its `retry-after`, else for the reset of the exhausted rate limit.
- A 429 for the monthly spend cap stops offering the models with the reason "monthly spend cap" until access resumes. A 402 is a billing problem: the models stay unoffered, and the job's last error shows Anthropic's message. A 400 whose message mentions the credit balance is treated as no credit too: the models stay unoffered with the reason "credit balance too low".
- A 403 or 404 for one model stops offering only that model for a while. A rejected key files a worker Issue.
- Other answers, such as any other 400 or a 413, fail the job with Anthropic's message, without the key and cut to 200 characters.
- RPM and RPD count per worker process: two workers on one key each get the full limit, and a restart resets the count.
- The worker passes the key itself and ignores `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL` and `ANTHROPIC_LOG`. The SDK still adds the headers in `ANTHROPIC_CUSTOM_HEADERS` to every request, after the key, so an `Authorization` or `x-api-key` line there replaces or adds to it: leave `ANTHROPIC_CUSTOM_HEADERS` unset in the worker's environment. A worker with the Anthropic key logs a warning at start when it is set.
- A listed `claude-opus-5-5` or `claude-sonnet-5-5` also gets `llm:anthropic:<model>:search`, which searches with Anthropic's `web_search` tool ([web search](#model-steps-and-web-search); up to 8 searches, a paused turn resumed up to 3 times in the same container; a turn still paused after that, or an answer cut at `max_tokens`, fails the attempt). The pages the model cites, then the other pages its searches returned, are the sources of the step.

## Gemini

With `WILLY_GEMINI_API_TOKEN` the worker lists Gemini's models every minute and offers `llm:gemini:<model>` for each that generates content.

- A quota answer or the RPM/RPD limit pauses every Gemini model of the worker until it resets.
- A rejected key files a worker Issue.

## Upgrading

- The API applies its database migrations when it starts. Stop the old API before you start the new one: an old API still serving during a migration can write what the new schema no longer expects, and two APIs starting together run the same migration twice.
- Workers can keep running while the API is replaced, but restart them, the background worker included, with the API.
- A database created before the current migration baseline does not upgrade: the API refuses to start with `relation "attachments" already exists`. To move to it, stop willy, pull the new version, save your companies with `bun run companies:export -- --out companies.csv`, reset the database (drop and recreate it, or remove the Postgres volume), and start willy. Add the companies back from the CSV with the Manual source's bulk add, at most 500 rows a batch.

The migrations create one Postgres extension:

| Extension                    | Used for                       | Command, outside the bundled image |
| ---------------------------- | ------------------------------ | ---------------------------------- |
| `pg_trgm` (Postgres contrib) | Lead-name suggestions over MCP | `CREATE EXTENSION pg_trgm;`        |

The bundled Postgres image has it and its role is a superuser. On any other Postgres, either run the API as a role allowed to create the extension or create it once as a superuser before the first start.
