# Running with containers

willy publishes three images to the GitHub Container Registry, for `linux/amd64` and `linux/arm64`:

| Image                        | Runs                                                                                                                   |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `ghcr.io/a-h-i/willy-api`    | The API (default command), the background worker (`bun packages/api/src/background.ts`) and the setup commands below   |
| `ghcr.io/a-h-i/willy-web`    | The dashboard, and the one address browsers open: it serves the dashboard, `/api/*` from the API and `/nats` from NATS |
| `ghcr.io/a-h-i/willy-worker` | A job worker, with httpx, dnsx, subfinder and trafilatura                                                              |

Tags: `latest` (main), the version (`1.2.3` and `1.2` from tag `v1.2.3`) and `sha-<commit>`. Every image runs as a non-root user.

## Docker Compose

[`deploy/compose.yaml`](../deploy/compose.yaml) runs the whole stack: Postgres, Garage for attachments, NATS, the API, the background worker, the dashboard and, under the `worker` profile, a job worker. It needs only that file and a `.env` beside it.

Choose the version first: a release tag such as `v1.2.3` once one exists, or `main`, which the `latest` images track. Take the compose file and the images from the same version.

1. Download the compose file of that version into an empty directory:

   ```sh
   curl -fsSLO https://raw.githubusercontent.com/a-h-i/willy/<version>/deploy/compose.yaml
   ```

2. Generate the secrets into `.env`, readable only by you, and record the image tag (`1.2.3` for `v1.2.3`, `latest` for `main`). The first command refuses to overwrite an existing `.env`:

   ```sh
   (set -o noclobber; umask 077; docker run --rm ghcr.io/a-h-i/willy-api:<tag> bun packages/api/src/cli/deploy-env.ts > .env)
   echo "WILLY_VERSION=<tag>" >> .env
   ```

   The command prints a fresh database password, Garage keys and NATS seeds to standard output only. Run it once: new seeds or keys need a new database or object store.

3. Start the stack:

   ```sh
   docker compose up -d --wait
   ```

   - The `init` service writes NATS's configuration from the seeds and lets the dashboard's origin upload to the bucket. It runs on every `up` and exits.
   - The API applies its migrations when it starts.

4. Open the setup link the API logs, and create the first account:

   ```sh
   docker compose logs api | grep "finish setup"
   ```

5. Create a worker token in Settings, Worker tokens, add it to `.env` as `WILLY_WORKER_TOKEN=<token>`, and start the job worker:

   ```sh
   docker compose --profile worker up -d
   ```

The dashboard is at `http://127.0.0.1:8080`, and the object store at `http://127.0.0.1:3900`, which browsers reach to upload and read attachments. Nothing else is published: Postgres, NATS and the API are reachable only inside the compose network.

### Variables

Set these in `.env` too. Each has a default for a stack opened on the same machine.

| Variable                           | Default                    | Meaning                                                                                                                         |
| ---------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `WILLY_WEB_ORIGIN`                 | `http://127.0.0.1:8080`    | The address users open, exactly as in the browser's address bar                                                                 |
| `WILLY_NATS_WS_URL`                | `ws://127.0.0.1:8080/nats` | `/nats` on that address: `ws://` for `http://`, `wss://` for `https://`                                                         |
| `WILLY_S3_PUBLIC_URL`              | `http://127.0.0.1:3900`    | The object store's address as browsers reach it                                                                                 |
| `WILLY_ALLOWED_HOSTS`              | empty                      | The host name of `WILLY_WEB_ORIGIN` when it is not `127.0.0.1` or `localhost` (see [API variables](operating.md#api-variables)) |
| `WILLY_PUBLISH_ADDR`               | `127.0.0.1`                | The host address the dashboard and object store ports listen on; `0.0.0.0` for every interface                                  |
| `WILLY_HTTP_PORT`, `WILLY_S3_PORT` | `8080`, `3900`             | The published ports of the dashboard and the object store                                                                       |
| `WILLY_VERSION`                    | `latest`                   | The image tag; pin it to a release, matching the compose file                                                                   |
| `WILLY_IMAGE_PREFIX`               | `ghcr.io/a-h-i/willy`      | Where the images come from; `<prefix>-api`, `-web` and `-worker`                                                                |
| `WILLY_COMPOSE_PROJECT`            | `willy`                    | The compose project name                                                                                                        |
| `WILLY_LOG_LEVEL`, `WILLY_METRICS` | `info`, `0`                | As in [Logs and metrics](operating.md#logs-and-metrics)                                                                         |

The worker passes on these [Worker variables](operating.md#worker-variables): the provider keys (`WILLY_DEEPSEEK_API_TOKEN`, `WILLY_TAVILY_API_TOKEN`, `WILLY_GEMINI_API_TOKEN`, `WILLY_ANTHROPIC_API_TOKEN`, `WILLY_OPENAI_BASE_URL` and `WILLY_OPENAI_API_TOKEN`, `WILLY_GITHUB_TOKEN`), their `_RPM` and `_RPD` limits, `WILLY_WORKER_*_MAX_PARALLEL` and `WILLY_WORKER_HTTP_TOOLS`. The secrets of [HTTP tools](operating.md#http-tools) go in `worker.env` beside the compose file, one `WILLY_HTTP_SECRET_<NAME>=<value>` per line; the worker reads it when it exists. It reaches Ollama on the host at `http://host.docker.internal:11434`; set `WILLY_OLLAMA_URL` to use another.

After changing `WILLY_WEB_ORIGIN`, run `docker compose up -d` again, so `init` rewrites NATS's allowed origin and the bucket's CORS rule, then `docker compose restart nats` so NATS reads it.

An assistant connects over MCP at `/api/mcp` on the dashboard's address (`http://127.0.0.1:8080/api/mcp`); see [Drafting with your assistant](assistant.md).

With `WILLY_METRICS=1`, scrape `http://api:8787/metrics` from a container on the compose network (compose adds `api` to `WILLY_ALLOWED_HOSTS`); the dashboard's address answers 404 for `/api/metrics`.

### Opening it from other machines

- Set `WILLY_WEB_ORIGIN`, `WILLY_NATS_WS_URL` and `WILLY_S3_PUBLIC_URL` to the addresses users open, and `WILLY_ALLOWED_HOSTS` to the host name.
- Set `WILLY_PUBLISH_ADDR=0.0.0.0`, or put a reverse proxy that terminates TLS in front of ports 8080 and 3900. The proxy passes the `Host` and `Origin` headers through unchanged and upgrades `/nats` to a WebSocket.
- Expose it only on a trusted network, or through a tunnel or VPN.

### Upgrading

Download the new version's compose file (step 1), set `WILLY_VERSION` to the new version and run `docker compose up -d`. Compose stops the old API before it starts the new one, which applies the migrations; the background worker and the job worker restart with it. See [Upgrading](operating.md#upgrading).

### Data

| Volume      | Holds                                     |
| ----------- | ----------------------------------------- |
| `db`        | Postgres                                  |
| `storage`   | Attachments                               |
| `nats-conf` | NATS's configuration, rewritten by `init` |

`docker compose down -v` removes them all.

## Other runtimes

On Docker without compose, or on Kubernetes, run the same containers with the same variables:

- The API listens on `0.0.0.0:8787` and answers `GET /health`. Run one at a time ([Upgrading](operating.md#upgrading)).
- The background worker is the API image with the command `bun packages/api/src/background.ts`.
- The web image listens on `8080` and answers `GET /healthz`. It proxies to `api:8787` and `nats:8080`; set `WILLY_API_UPSTREAM` and `WILLY_NATS_WS_UPSTREAM` (`host:port`) to point it elsewhere.
- `bun packages/api/src/cli/deploy-init.ts --nats-conf <file> --garage-admin <url>` in the API image writes NATS's configuration (from `WILLY_NATS_*_SEED` and `WILLY_WEB_ORIGIN`) and sets the bucket's CORS rule through Garage's admin API (with `WILLY_S3_ADMIN_TOKEN` and `WILLY_S3_BUCKET`); each flag is optional.
- With another S3-compatible store, set `WILLY_S3_*` as in [Object storage](operating.md#in-production) and use `--s3-cors` instead of `--garage-admin`: it sets the CORS rule over the S3 API with the bucket's own keys, at `WILLY_S3_INTERNAL_ENDPOINT` when set. It replaces the bucket's CORS rules, so give willy a bucket of its own.
- The worker needs `WILLY_API_URL` and `WILLY_WORKER_TOKEN`.

## Building the images

```sh
docker build --target api -t willy-api .
docker build --target web -t willy-web .
docker build --target worker -t willy-worker .
```

Then run the stack with `WILLY_IMAGE_PREFIX=willy WILLY_VERSION=latest`. The dashboard in the web image calls the API at `/api` on its own address.
