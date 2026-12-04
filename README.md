# willy

A local AI SDR tool: it keeps your services, leads and outreach work in one place on your own machine.
A dashboard and an API drive pull-based workers that do the jobs, here or on other machines.

[GLOSSARY.md](GLOSSARY.md) defines the words willy uses.

## Prerequisites

- [mise](https://mise.jdx.dev) (installs the pinned Bun version)
- Docker (runs Postgres 19 with pgvector and the object store; the API needs Postgres 18 or later with the `vector` extension available)

## Run

```sh
mise install && bun install && bun run dev
```

This starts Postgres, the object store and NATS, then the API, the background worker, the dashboard and one local worker, with prefixed output. Ctrl-C stops them all except Postgres, the object store and NATS, which keep running; stop Postgres with `docker compose stop`, the object store with `docker compose --profile storage stop` and NATS with `docker compose --profile nats stop`.

| What         | Where                             |
| ------------ | --------------------------------- |
| Dashboard    | http://127.0.0.1:5173             |
| API          | http://127.0.0.1:8787             |
| Postgres     | localhost:55433 (`WILLY_DB_PORT`) |
| Object store | 127.0.0.1:55434 (`WILLY_S3_PORT`) |

The local worker's token is saved in `.env.local` (gitignored) and reused on later runs.

### First run

A fresh database has no accounts. The API logs a setup link (`no users yet: finish setup`, with a URL ending in `/?setup=<code>`); open it, then create the first account with a name, an email and a password of 12 to 128 characters. The code is one-time and held in memory, so restarting the API before setup makes a new code and the old link stops working. Once an account exists the dashboard shows Sign in.

To browse without running jobs (and without loading a local LLM), start only Postgres, the object store, NATS, the API, the background worker and the dashboard with `bun run server`; start the worker separately with `bun run worker` when you want it, from the repository root so it reads `.env.local`.

### Upgrading

The API applies its database migrations when it starts. To upgrade, stop the old API before you start the new one: an old API still serving while the migration runs can write what the new schema no longer expects, and two APIs starting together run the same migration twice. Workers can keep running while the API is replaced. Restart the background worker with the API so both run the same build.

A migration runs `CREATE EXTENSION vector` (pgvector). The bundled Postgres image has it and its role is a superuser; on any other Postgres, install pgvector and run the API as a role allowed to create the extension, or create it once as a superuser (`CREATE EXTENSION vector;` in the willy database) before the upgrade. Another migration runs `CREATE EXTENSION IF NOT EXISTS pg_trgm` (in Postgres contrib) for lead-name suggestions over MCP; outside dev and CI the same applies: run the API as a role allowed to create it, or create it once as a superuser (`CREATE EXTENSION pg_trgm;`). Industry tags need a worker started with `WILLY_WORKER_EMBED=1`, which downloads a model on first use (see Industries). Companies that existed before the upgrade are re-crawled and looked up by a daily scheduler step, 200 a day at backfill priority, until none are left; nothing needs to be run.

## Configuration

The worker reads these environment variables:

| Variable                                  | Default                  | Meaning                                                                                             |
| ----------------------------------------- | ------------------------ | --------------------------------------------------------------------------------------------------- |
| `WILLY_API_URL`                           | `http://127.0.0.1:8787`  | Base URL of the API                                                                                 |
| `WILLY_WORKER_TOKEN`                      | from `.env.local`        | The token `bun run dev` or `bun run server` writes to `.env.local`                                  |
| `WILLY_CAPABILITIES`                      | empty                    | Comma-separated extra capabilities to offer, beyond the job types it handles                        |
| `WILLY_WORKER_DETERMINISTIC_MAX_PARALLEL` | `10`                     | Jobs run at once that need only local tools or the network; `-1` unlimited (runs as 500), `0` off   |
| `WILLY_WORKER_LOCAL_LLM_MAX_PARALLEL`     | `1`                      | Jobs run at once on a local model (Ollama); `-1` unlimited (runs as 500), `0` off                   |
| `WILLY_WORKER_REMOTE_LLM_MAX_PARALLEL`    | `2`                      | Jobs run at once on a remote model provider; `-1` unlimited (runs as 500), `0` off                  |
| `WILLY_WORKER_METERED_API_MAX_PARALLEL`   | `4`                      | Jobs run at once against a keyed API (such as `cred:github`); `-1` unlimited (runs as 500), `0` off |
| `WILLY_BUILD_VERSION`                     | the package version      | Build version the worker sends when it identifies                                                   |
| `WILLY_OLLAMA_URL`                        | `http://127.0.0.1:11434` | Base URL of Ollama, for `qualify_fit` and local facts jobs                                          |
| `WILLY_TAVILY_API_TOKEN`                  | unset                    | Tavily API key; the worker runs web search steps only when it is set                                |
| `WILLY_TAVILY_RPM`, `WILLY_TAVILY_RPD`    | no limit                 | Tavily searches this worker starts at most per minute and per day (until local midnight)            |
| `WILLY_GEMINI_API_TOKEN`                  | unset                    | Gemini API key; the worker runs the remote facts model steps only when it is set                    |
| `WILLY_GEMINI_RPM`, `WILLY_GEMINI_RPD`    | no limit                 | Gemini calls this worker starts at most per minute and per day (until midnight Pacific)             |
| `WILLY_WORKER_EMBED`                      | unset                    | `1` loads the embedding model and offers `embed_texts` (see Industries); only `0` or `1` allowed    |
| `WILLY_WORKER_CACHE_DIR`                  | `$XDG_CACHE_HOME/willy`  | Where the embedding model is stored (`~/.cache/willy` when `XDG_CACHE_HOME` is unset)               |
| `WILLY_LOG_LEVEL`                         | `info`                   | `error`, `warn`, `info` or `debug`; `debug` logs every claim, heartbeat and result                  |
| `WILLY_LOG_FORMAT`                        | JSON                     | `pretty` prints one readable line per record                                                        |

Run the worker from the same version as the API. A worker token only authenticates; each worker process opens its own session by identifying, and several processes can share one token. A session declares the lanes the process works and lives about two minutes past its last heartbeat, which also extends the leases of its jobs. A clean stop finishes running jobs and closes the session; if a process dies, its session lapses and its jobs return to the queue with an attempt used. System lists only live sessions, and revoking a token ends its sessions at once. A process identifies with its capabilities. The API writes each fit's prompt when a worker claims it and the worker sends it to the model as given, so a worker needs no prompt of its own; a fit's prompt is built from the Settings and the prompt version the API runs at that claim, and a fit whose prompt no longer matches when its result arrives is released without using an attempt, or uses one when its previous lease ended so too.

The API listens on `127.0.0.1` by default; set `WILLY_HOST=0.0.0.0` to make it reachable. Everything the dashboard uses needs a signed-in session; only the worker routes (identify, claim, heartbeat, report and close under `/workers/session`, and complete, fail and release under `/jobs/{id}/`) open with a worker token, and `GET /health`, `GET /openapi.json`, `/auth/status`, `/auth/setup`, `/auth/login`, `/auth/logout` (plus `GET /metrics` when enabled) are open to everyone. The session is a cookie, so the dashboard and the API must be served from the same site; the cookie is `Secure` (and named `__Host-willy_session`) when `WILLY_WEB_ORIGIN` is an `https:` origin. Still expose the API only on a trusted network, or through a tunnel or VPN.

`WILLY_WEB_ORIGIN` (default `http://127.0.0.1:5173`) is the one origin the dashboard is opened at, scheme, host and port exactly as in the browser's address bar: `http://localhost:5173` is a different origin from the default. It decides the API's CORS rule, the `Origin` every dashboard write must carry (any other answers 403 `forbidden_origin`), the setup link the API logs, the session cookie's `Secure` flag and name, and the CORS rule `bun run storage:up` sets on the local bucket (run it again after changing the variable). A dashboard built with `bun run web:build` calls the API at `VITE_WILLY_API_URL` (default `http://127.0.0.1:8787`), which must point at the same API.

The dashboard routes answer only to the hosts `127.0.0.1`, `localhost`, `[::1]` and `WILLY_HOST` (unless it is `0.0.0.0`), which blocks DNS-rebinding attacks from other websites; any other `Host` gets 403 `forbidden_host`. To open the dashboard or API under another name, list it in `WILLY_ALLOWED_HOSTS`, comma-separated, as `host` (any port) or `host:port`, for example `WILLY_ALLOWED_HOSTS=willy.lan,192.168.1.5:8787`. Worker routes need only their token, so workers can use any hostname.

## Accounts

Everyone with an account has equal rights. In Settings, Account and team, any user can add a teammate (name, email and an initial password, passed on outside willy), disable or re-enable a teammate and set a new password for one; nobody can disable or reset themselves there, and accounts are never deleted. Disabling or resetting ends that person's sessions at once. Change your own password in the same section; your other sessions end.

A locked-out user can be given a new password from the machine that runs the API:

```sh
bun run user:password -- <email>
```

It prints the new password once and ends that user's sessions; it refuses a disabled user. Sessions last 30 days and are renewed while in use; signing out or changing a password ends them.

## Dashboard

- **Leads** is the work list: the leads ready to contact in rank order, and a board of the leads in progress, with closed leads in the Older list below it. Move a lead between states by dragging it or from its menu; a move can be undone from its toast for a few seconds; do not contact asks to confirm and cannot be undone.
- **Lead** shows one lead's evidence, signals, fit and links, its history of moves and the actions that apply, and its log of entries.
- **System** shows the backlog of work by pipeline with an estimate of the time left, the issues willy and its workers raised (open and resolved) and the workers.
- **Insights** shows, for a period, how leads from each source, each pitched service and each signal went on: replies, talks, wins and how fast they closed.
- **Offer** holds your Services and their rules: unactivated services, activated services, and a Show inactive switch for deactivated ones.
- **Settings** holds Sources (including the always-present Manual source), Ranking and LLM, Account and team, and Worker tokens (create a token for a worker here, revoke it, and pass it to the worker as `WILLY_WORKER_TOKEN`).

A lead's fit card keeps every fit of its service. Each fit stores what it was made from: the service as it was, the dossier the model saw, the rule result, the model and its options, the exact prompt sent, the prompt version and hash, and the builds of the worker and the API. Older and Newer step through the fits, the card shows "n of N" with the fit's date and why it was made, and a past fit is read-only. A fit that was current when you contacted the lead is marked "current when contacted". A service with rules and no fit yet says "No fits yet". Flagging a signal as wrong, or removing the flag, adds a fit with the new flag set (and, for a signal it cites, the lower or restored score); no fit is ever rewritten. While a fit is queued or running the page refreshes by itself, and a "New fit" chip appears when one lands while you are looking at an older fit. A fit made before fit history reads "from before fit history". `bun run fits:check` reads every stored snapshot and lists the fits whose snapshot does not parse, with the first failing path; it connects with `DATABASE_URL` like the API, writes nothing and exits 1 when any fail.

### Export

Export on the Ready column downloads the ready leads the column shows, with its search and filters applied and no page limit, as one `.xlsx` workbook named for the time of the export. The workbook comes from a single read at one instant and shows what the board and the Lead page show at that moment, in the latest state only: each lead's rank, score and top fit are the board's, facts use the Lead page's values and wording, and a fitted service's rule columns come from its fit. Hidden contacts and removed contact URLs are left out: a draft whose addressee is hidden keeps its row with the addressee left blank.

- The About sheet comes first. It gives the export time, who exported it, the filters and the lead count, then lists every sheet and column with its meaning.
- Leads holds one row per lead with its `rank`. Offer and Offer terms describe your services and join to the other sheets by `service_slug`. Fits, Rules, Facts, Fact sources, Signals, Contacts, Drafts, Notes, Evidence and the smaller sheets hold one row per item and join to Leads by `lead_id`; a draft's outdated reasons join to Drafts by `draft_id`, and Signal fields join to Signals by `signal_key` with `step`, since two steps can find the same key.
- No cell holds JSON, and list items, such as a job post's keywords, are rows of their own. The one exception is a contact's `role_kinds`, a comma-joined list of role names from a fixed set.
- The workbook holds links and short excerpts, not full page text. Times are ISO 8601 in UTC. Text past Excel's 32,767-character cell limit ends with `… [truncated]`, and characters XML forbids are removed.
- There is no cap on leads; 5,000 leads take about 17 seconds, and the button reads Exporting… meanwhile. A sheet that would pass Excel's 1,048,576 rows is refused with a 422 naming the sheet; that and any other failure show as a message under the Ready heading.

The same export is `GET /leads/ready/export` with the board's `q`, `services` and `sources` filters, for a signed-in user.

### Entries and attachments

The quick-entry bar on a lead writes an entry to its log: a note of up to 10,000 characters and up to 20 attachments, each up to 50 MiB. Entries carry their author and time, any signed-in user can delete any entry, and deleting an entry deletes its attachments. Attachments go to a private bucket: the browser uploads straight to the object store through a presigned URL, and opening one from the attachments panel uses a short-lived presigned download URL. When the API runs without object storage, entries stay text-only.

Objects that lose their entry, uploads never attached to an entry (after 24 hours) and objects the store could not delete are removed by a background sweep, which retries until the store accepts the delete.

### Lead lifecycle

A company becomes a lead (`new`) when a source finds it. When a fit for one of your services reaches the ranking cutoff, willy moves it to `ready` and keeps the ready leads in rank order, so the best one is first. A lead below the cutoff, disqualified by the LLM or passing no service stays `new` with that reason, and a `ready` lead that stops qualifying goes back to `new` with it. Once you move a lead yourself, willy stops moving it.

You take it from there: `contacted` (name the services you pitched), `replied`, `talking`, then `won`, `lost` or `cold`; `disqualified` and `do_not_contact` close a lead for your own reasons. Every move is recorded in the lead's history with who made it.

## Drafting with your assistant

willy does not write outreach itself: your own assistant (Claude Code, for example) reads willy over MCP and saves its drafts back. The endpoint is `<api>/mcp` (`http://127.0.0.1:8787/mcp` by default), stateless Streamable HTTP, and it answers only to a personal MCP token.

1. In Settings, Account, MCP tokens, create a token and copy it; it is shown once. It acts as you, and its name is recorded as the "via" on everything it saves. Revoke it there when you stop using it. Besides drafts and contacts, a token can also edit Who we are, customer profiles and services, and activate services, which makes willy re-score leads on the GPU; keep a permission prompt on `save_services` and `set_service_states` in your assistant.
2. Add willy to Claude Code at user scope:

   ```sh
   claude mcp add --scope user --transport http willy http://127.0.0.1:8787/mcp --header "Authorization: Bearer <token>"
   ```

   Keep it at user scope, where the token stays in your own config. In a project's `.mcp.json`, which is shared and often committed, write `${WILLY_MCP_TOKEN}` instead of the token and set the variable in your shell.
3. Ask your assistant about your leads. It reads the offer once (`get_offer`), picks Ready leads, reads each lead's context and saves drafts for several leads in one call; you review every draft on the lead page before sending it.

The URL's host must be one of the hosts the API answers to (`127.0.0.1`, `localhost`, `[::1]`, `WILLY_HOST` and `WILLY_ALLOWED_HOSTS`, see Configuration); any other host gets 403 `forbidden_host`, which Claude Code reports as a failed connection. A missing, unknown or revoked token is 401; a dashboard session cookie does not open `/mcp`. Each token may make 120 tool calls a minute.

## Object storage

`bun run dev` and `bun run server` start the local object store (Garage, in Docker) through `bun run storage:up`. Start it only that way, never with a bare `docker compose up`: the command generates the keys, writes the `WILLY_S3_*` values to `.env.local` (gitignored, mode 0600), creates the bucket and sets its CORS rule for the dashboard origin. To remove the store and its data:

```sh
docker compose --profile storage down -v
```

After changing `WILLY_S3_PORT`, update `WILLY_S3_ENDPOINT` in `.env.local` to match; the endpoint is not rewritten for you.

### In production

Point the API at any S3-compatible store with these variables:

| Variable                                               | Meaning                                          |
| ------------------------------------------------------ | ------------------------------------------------ |
| `WILLY_S3_ENDPOINT`                                    | Endpoint the API and browsers both reach         |
| `WILLY_S3_REGION`                                      | Region (default `garage`)                        |
| `WILLY_S3_BUCKET`                                      | Bucket for attachments                           |
| `WILLY_S3_ACCESS_KEY_ID`, `WILLY_S3_SECRET_ACCESS_KEY` | A key with read, write and delete on that bucket |
| `WILLY_S3_VIRTUAL_HOSTED`                              | `1` for providers that want bucket-in-host URLs  |

Without the endpoint, bucket and both keys the API runs without attachments. Set up the store as follows:

- A private bucket, with a key limited to it.
- An endpoint the users' browsers can reach, over https when the dashboard is served over https.
- A CORS rule on the bucket that allows `PUT` from the dashboard's origin.
- Hetzner Object Storage, for example: endpoint `https://<location>.your-objectstorage.com`, the location (for example `fsn1`) as the region, and `WILLY_S3_VIRTUAL_HOSTED=1`.

An upload URL lets whoever holds it write an object of any size and type at that one key until it expires, 10 minutes after it is issued. The URL goes only to the signed-in user who asked for it, and the size is checked on the stored object when the entry is written. `WILLY_S3_RPC_SECRET`, `WILLY_S3_ADMIN_TOKEN` and `WILLY_S3_ADMIN_PORT` configure only the local Garage.

## NATS

`bun run nats:up` starts the local NATS server (in Docker, memory only) the same way `storage:up` starts the object store. It generates the operator and account keys in `nats/keys/` (gitignored, mode 0600), writes `nats/nats.conf` and adds `WILLY_NATS_URL`, `WILLY_NATS_WS_URL`, `WILLY_NATS_SIGNING_SEED` and `WILLY_NATS_ACCOUNT` to `.env.local`, then waits until the server reports healthy. Its WebSocket listener accepts only `WILLY_WEB_ORIGIN`. Start it only that way, never with a bare `docker compose up`; stop it with `docker compose --profile nats stop`.

| Port                                                | Default |
| --------------------------------------------------- | ------- |
| Client (`WILLY_NATS_PORT`)                          | 55436   |
| WebSocket (`WILLY_NATS_WS_PORT`)                    | 55437   |
| Monitoring, health only (`WILLY_NATS_MONITOR_PORT`) | 55438   |

A rerun restarts NATS when its keys or `WILLY_WEB_ORIGIN` changed; `bun run nats:up --force` makes new keys. After changing a port, update `WILLY_NATS_URL` or `WILLY_NATS_WS_URL` in `.env.local` to match; they are not rewritten for you.

The dashboard connects to NATS over a WebSocket at `WILLY_NATS_WS_URL`. The API hands each signed-in browser a subscribe-only token in an `httpOnly` cookie, valid for 24 hours; the dashboard asks for a new one whenever it connects with under an hour left. Signing out or disabling a user does not revoke a token already issued: it stays valid until it expires, 24 hours after it was issued. Rotating the keys does: NATS restarts with the new keys, every open tab loses its connection, asks the API for a new token and reconnects.

When the dashboard is served over https, the WebSocket must be too, and it must be served on the API's host name: the cookie belongs to that host only, so a separate host for NATS gets no cookie and is refused. Proxy `wss://<api host>/nats` to NATS's WebSocket port on loopback (`127.0.0.1:55437`, or `WILLY_NATS_WS_PORT`), which speaks plain `ws`; the proxy terminates TLS. It must upgrade the connection and pass the browser's `Origin` header through unchanged, because NATS accepts only `WILLY_WEB_ORIGIN`. For nginx, inside the API's `server` block:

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

Set `WILLY_NATS_WS_URL=wss://<api host>/nats`. After setting an https `WILLY_WEB_ORIGIN`, rerun `bun run nats:up` (it rewrites the allowed origin and renames the cookie to `__Host-willy_nats`) and restart the API. Keep the client and monitoring ports off the network.

To rotate the keys, run `bun run nats:up --force`, then restart the API and the background worker so they sign with the new key.

### Background worker

The background worker (`bun run background`, started by `bun run dev` and `bun run server`) keeps open pages current. The API sends a refresh request to NATS for each object a write changes; the background worker reads it with the same functions the API's routes use and publishes the result to the browsers that show it, one read at a time, and rebuilds each list (the board, the lists under System, Sources) at most every 2 seconds. Each time it starts or reconnects to NATS it tells open pages to reload what they show. It reads `DATABASE_URL` and the `WILLY_NATS_*` variables like the API, uses at most two database connections, serves no HTTP and exits with an error when NATS is not configured. It publishes a beat on `willy.beat` every 10 seconds; a page counts itself live only while it is connected and has seen a beat in the last 30 seconds, so stopping the background worker turns the dashboard's Live indicator to Not live within 30 seconds, and it turns Live again once the worker is back. Without the background worker, or without NATS, pages update when you return to them.

## Logs and metrics

The API, the background worker and the worker log JSON, one record per line. `WILLY_LOG_LEVEL` sets the level (default `info`) and `WILLY_LOG_FORMAT=pretty` prints readable lines for the terminal. Set `WILLY_METRICS=1` on the API to serve Prometheus metrics at `GET /metrics`: `willy_http_requests_total`, `willy_http_request_duration_seconds`, `willy_jobs_finished_total`, `willy_jobs`, `willy_lead_transitions_total`, `willy_issues_recorded_total`, `willy_sign_ins_total` (by outcome), `willy_entries_total` (created or deleted), `willy_attachment_objects_deleted_total` (deleted or failed), `willy_attachments` (by state), `willy_sessions` (sessions not yet expired), `willy_worker_sessions` (live worker sessions), `willy_worker_sessions_ended_total` (by reason), `willy_worker_protocol_rejections_total` (by reason) `willy_live_refresh_requests_total` (refresh requests sent to NATS or dropped, by result), `willy_facts_found_total` (fact signals a facts merge added, by kind and provider), `willy_tender_notices_total` (tender records of source runs, by source and outcome) and `willy_cloud_ranges_refresh_total` (cloud range refreshes applied, by provider and outcome).

At start the worker reports a warning to the API (`POST /workers/session/{id}/report`) for each enrichment tool it did not find and each LLM provider that is unreachable or lists no models; they appear under System, Issues.

## Worker tools

`mise install` pins the tools (and prepares the trafilatura environment) the worker's enrichment steps use: `httpx`, `dnsx` and `subfinder` (ProjectDiscovery), plus `uv` for `tools/trafilatura`, a small Python project behind the `willy-trafilatura` launcher in `tools/bin` (on `PATH` through mise). At start the worker checks which of them run and offers `tool:<name>` for each, `cred:github` when `WILLY_GITHUB_TOKEN` is set, and `net`. `WILLY_LIVE_TESTS=1 mise exec -- bun run test` (the mise tools must be on `PATH`) also runs a smoke test against the real tools.

## Discover & enrich

Sources find companies; enrichers then fill in their signals (DNS, HTTP, pages, subdomains, GitHub). Every built-in source is seeded disabled except the Manual source, which has no switch and is always on. To use one, open Settings, Sources, set its limits (for example "max new per run"), enable it and press Run now. Companies and their signals appear as leads, and System, Backlog shows each run's progress through enrichment and fitting.

- Tools: `mise install` prepares `httpx`, `dnsx`, `subfinder` and the trafilatura environment (see Worker tools). A step whose tool is missing on the worker stays queued until a worker that has it claims it.
- `WILLY_GITHUB_TOKEN` (optional): a free GitHub personal access token with no scopes (public data only). Set it where the worker runs to enable the github step; without it those jobs stay queued.
- `WILLY_LIVE_TESTS=1 mise exec -- bun run test` (the mise tools must be on `PATH`) also runs opt-in smoke tests against the real tools and sites (the github one needs the token).
- Job boards: boards the site links to count. A board found by guessing the company's name counts only when its own content links the company's domain: a Greenhouse job's page address, a Lever or Ashby posting's text, or a Workable account's description. A job's keywords are what its posting text mentions.
- Hosting: each hosting signal names the host it describes. The subdomains step also checks `app.`, `dashboard.`, `console.` and `portal.` under the domain (unless the domain has wildcard DNS) and reports their hosting; hosting that leaves the company's domain is dropped.
- Politeness: the crawler sends an honest User-Agent, obeys `robots.txt`, fetches at most 10 pages per company and makes at most 1 request per second per host.

## Tender and cloud sources

Besides `yc`, `hn` and `list`, three sources read public procurement notices: `ted` (EU Tenders Electronic Daily, for the countries you pick; seeded as "TED (RO, GR, IE)"), `uk_fts` (UK Find a Tender) and `uk_cf` (UK Contracts Finder). Each is seeded disabled with a default selection of IT CPV codes, the roles `buyer` and `winner` and keywords in English, Romanian and Greek; Settings, Sources edits the selection (roles, CPV codes, keywords, and countries for TED). A notice's buyer or winner becomes a company when its website resolves to a registrable domain; a notice whose party has no domain, or only a website on a domain many public bodies share (a government portal, for example), is dropped and counted under the run's drop reasons (`no_domain`, `shared_host`). Each notice kept becomes a `tender` signal on the company: its source, notice, role, title, value, deadline and CPV codes.

willy also checks every company's addresses against the published IP ranges of AWS, Azure and Google Cloud. A match adds a `cloud_host` signal with the provider, region, area (`EU`, `UK`, `US`, `GCC`, `edge` or `other`) and host. The worker job `cloud_ranges` downloads each provider's file; the scheduler queues a refresh for a provider unchecked for 7 days (a failed one retries after a day), and companies whose hosts moved into or out of a range are re-marked. A `cloud_host` signal says where the website is served from, not where the company keeps its data: a shop on a site builder such as Shopify or Wix shows that builder's cloud and region.

The job types are `source_run`, `enrich_dns`, `enrich_http`, `enrich_pages`, `enrich_subdomains`, `enrich_jobs`, `enrich_github`, `qualify_fit`, `wikidata_lookup`, `search_tavily`, `llm_extract`, `feed_fetch`, `hn_search`, `cloud_ranges`, `embed_texts` and `ping`.

## Industries

Settings, Industries holds your industry anchors: a label and a short description each. A company's keywords come from its pages' metadata, the facts model, Wikidata, tender notices (a buyer's activity, else its CPV labels; a winner's CPV labels) and source tags. Keywords and anchors are embedded, and a company is tagged with the anchors its keywords match closely enough, at most three, shown as chips on the Lead page with the keyword each came from. Editing an anchor moves the tags of live leads; a past fit card keeps the tags it was made with. Archiving an anchor removes its tags. A company's fit can be judged before its keywords are embedded, so its first fit card may carry no tags or older ones; a later tag change does not judge it again, its next evidence does. A service rule can test `company.industries`; an anchor a rule names cannot be archived until the rule is changed, and the refusal names the service and the rule.

Embedding runs on a worker started with `WILLY_WORKER_EMBED=1` (`bun run dev` passes the variable on to its local worker; set it in the shell first). The model is `minishlab/potion-multilingual-128M`, fetched from Hugging Face on first use into `WILLY_WORKER_CACHE_DIR`, checked against pinned hashes and reused after that. The download is about 531 MB and plan for about 1.25 GB of memory on that worker (the 512 MB model table and the parsed tokenizer). While the model cannot be downloaded or loaded, the worker stops offering embedding, files a worker Issue and tries again after a minute, then after longer waits up to an hour; its `embed_texts` jobs stay queued. Without such a worker, `embed_texts` jobs stay queued and no company is tagged; Settings, Industries then says how many are waiting, and System's queue counts them under Enrich as Embeddings. Stored vectors of texts that no keyword or anchor uses any more are deleted once a day.

## Company facts and posts

Each company gets a run of steps that collect its facts (team size, headquarters, founding year, leaders) and its founders' and company posts. Every step is a job any worker with the right capability can claim; a step whose worker is not running waits in the backlog and is merged when it lands. The facts of every step are merged by precedence, best first: Gemini search, local-model search, Wikidata, the site's own structured data, the local model reading the site's pages. A kind a later run does not find keeps its stored value.

Facts steps:

- `site`: the organization data (JSON-LD) the pages step found on the company's own pages. No key.
- `wikidata`: a Wikidata lookup by the company's website. No key.
- `search`: a Tavily web search for the company, stored as pages. Needs `WILLY_TAVILY_API_TOKEN` on a worker.
- `pages`: the local model (Settings, Ranking and LLM, Facts model, an Ollama model) reads the company's pages for the facts still missing.
- `search-local` and `search-gemini`: the local model, and a Gemini model, `gemini-3.5-flash-lite` unless changed under Remote facts model (on by default; queued once a worker has `WILLY_GEMINI_API_TOKEN`; clear the setting to turn it off), read the search pages for the facts still missing.

A model step is ended at claim, without a model call, when the other steps already filled every core fact. A model answer is kept only when its quotes appear in the page it cites. The fits the sweep queues for a company, refits included, wait for its facts steps, however long a step waits for a worker: a leased facts step holds them, and a queued one holds them while a core fact (team size, headquarters, founded) is missing. Once every core fact is found, queued facts steps no longer hold them. System shows the waiting steps: Queue counts them under Enrich (Wikidata, Web search, Facts model), and Backlog counts the company as enriching while they hold its fits, with an estimate of "waiting for a worker" when no facts step finished in the last 15 minutes. A failed facts step counts as finished, and the fit then reads that the team size is unknown. A company whose site was never crawled still gets a facts run, started by the fits sweep (search and Wikidata need only its name and domain). A change in a company's facts marks its fits stale and a prospect is refitted; a lead you have contacted is left as it is.

Posts steps:

- `feeds`: the RSS and Atom feeds the company's pages link to. No key.
- `hn`: Hacker News stories linking to the company's domain. No key.
- `search_posts`: a web search for posts by the company's leaders. Needs `WILLY_TAVILY_API_TOKEN` and the "Search the web for founders' posts" switch in Settings, Ranking and LLM (off by default; one more search credit per company).

A run lasts 90 days: the next pages completion after that starts a new one, and its findings replace the previous run's. Posts older than the retention setting (default 365 days) are swept. To start runs for companies enriched earlier, and to refit fits made with another prompt version:

```sh
bun run m6:backfill -- runs --limit <n>
bun run m6:backfill -- fits --version <prompt version> [--limit <n>]
```

`runs` starts a run for up to `n` companies that have none. `fits` queues a fit for each prospect whose current fit used another prompt version (default limit 200); the old fit stays current until the new one replaces it.

`scripts/bakeoff/` holds scripts that run a model or a facts step over your own exported companies and write comparison reports (`export-fits.ts`, `fit.ts`, `fit-report.ts`, `export-companies.ts`, `facts-search.ts`, `facts.ts`, `facts-report.ts`). The exports read `DATABASE_URL` in a read-only transaction; the runs call the local Ollama or the keyed providers.

## Qualify & rank

A service is unactivated until you first activate it: an unactivated service is fully editable and can be deleted. Activating asks for confirmation and freezes its name, pitch, target signals and disqualifiers; an activated service can then only be deactivated, and Duplicate on its Details tab opens a new unactivated service prefilled from it. A service import is refused when it would change a frozen field. Activating a service, or editing its rules, queues fits for the prospects that now pass.

Each service carries rules (Services, rules editor): a CEL expression over a company's facts and signals, worth points or disqualifying. `matches()` takes a regex without inline flags such as `(?i)`; lower-case the text with `lowerAscii()` and write the pattern in lower case. A rule whose `matches()` pattern does not compile is refused when it is saved. The seeded hosting rules score the app hosts, not the marketing site, and the seeded hiring rules read the job title. Rule scores are computed locally for every company and refreshed when its signals change. A company that reaches a service's threshold gets one `qualify_fit` job whose priority is its rule score.

A fit is an LLM judgement of one service against one company's dossier: a rating (none, weak, partial or strong) for each of the service's target signals, a rationale and disqualifiers, each citing signals or pages. The score is the rating points as a share of all strong; a service without target signals keeps the model's own 0 to 100 score. Citations that the dossier does not contain are dropped; page citations count with signal citations; flagging a cited signal as wrong ("wrong?") lowers the score at once, and the lead shows how many citations hold.

A lead qualifies when a fit's adjusted score (after "wrong?" flags) reaches the ranking cutoff (Settings, Ranking and LLM, default 50). Leads are ranked by lead score: the adjusted fit weighted by service priority, region, team size, source and freshness. The weights order leads but never move one across the cutoff. Leads below the cutoff, disqualified by the LLM or passing no service stay `new` with that reason. Re-qualify queues a fresh fit at the head of the line; on one lead it is not held by facts, while Re-qualify on a service skips companies that have no fit for the service and still wait for facts, and says how many. A company named only by its domain, from any source, takes the name from its home page.

### Manual source

The Manual source is always there and always on: it is never deleted, has no switch or Run now, and never runs on a schedule. Its weight is set under Settings, Ranking and LLM like any source's. Open its row in Settings, Sources for Add company and Recent adds.

- Add company takes one domain, normalised like any source's (a URL such as `https://www.example.com/about` becomes `example.com`).
- It skips the source filters but not the domain blocklist.
- It refuses a domain willy already has, saying which source found it and when, with a link to its lead.
- Recent adds lists each add with who made it and the outcome.
- A manual add's jobs, a Refresh signals included, run at Re-qualify's priority, and the sweeps take it first, until the sweep queues its first fits or the lead leaves the prospects (contacted, disqualified or do not contact); a Re-qualify you click still goes first. The first fits keep that priority until they land; after that its jobs run at normal priority.

### Ollama

Fits run on a worker that can reach Ollama, which the worker finds at `WILLY_OLLAMA_URL` (default `http://127.0.0.1:11434`) and offers as `llm:ollama:<model>` for every installed model. The worker discovers models when it starts, so restart it after pulling a model (`ollama pull qwen3:32b`); until then fits for that model wait in the backlog. Then choose it in Settings, Ranking and LLM. A worker runs at most `WILLY_WORKER_LOCAL_LLM_MAX_PARALLEL` fits on Ollama at once (default 1), while other jobs keep running.

While fits are queued and no worker with a live session offers the chosen model, the Ranking and LLM tab shows "N fits waiting — no active worker offers <model>".

The qualify guidance fragment (same section, up to 2000 characters) is added to the prompt's instructions, for facts and priorities the fit should weigh, such as your territory or the customers you favour. It counts against the prompt's context, so a long fragment leaves less room for the company's dossier. A fragment that changes how strictly to score shifts this task's scores against the rest of the leads, since fits already scored keep their scores until re-qualified.

A model or fragment change applies from the next fit a worker picks up; queued fits are not rewritten.

Requests use a 16384-token context and `keep_alive` 30m, so the model stays loaded between fits. `qwen3:32b` at that context runs 100% on a 24 GB GPU and a fit takes about a minute; at 20480 it spills partly to CPU, so the context is not raised. On a smaller GPU use a smaller model.

## Checks

```sh
bun run lint && bun run test
```

The tests need Postgres (`TEST_DATABASE_URL`) and a running NATS: after `bun run nats:up`, export its values as `TEST_NATS_URL`, `TEST_NATS_WS_URL`, `TEST_NATS_SIGNING_SEED` and `TEST_NATS_ACCOUNT` (the `WILLY_NATS_*` lines of `.env.local`, renamed). Tests that need NATS are skipped when these are unset, and fail when `CI=true`.

## Licence

GPL-3.0-or-later. See [LICENSE](LICENSE).
