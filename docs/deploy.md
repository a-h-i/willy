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

## Kubernetes

The Helm chart in [`deploy/helm/willy`](../deploy/helm/willy) runs willy's server side: the API, the background worker, the dashboard and NATS, one replica each, with Postgres on [CloudNativePG](https://cloudnative-pg.io) or a database of your own, and attachments in an S3-compatible bucket. It runs no job worker: workers run where the models are ([Connect a worker to a hosted willy](#connect-a-worker-to-a-hosted-willy)). Every pod meets the `restricted` Pod Security Standard.

Install a released version: each release `vX.Y.Z` publishes chart version `X.Y.Z`, which runs the images `X.Y.Z` of the same release. Pin it with `--version`; the release notes are on [GitHub Releases](https://github.com/a-h-i/willy/releases).

```sh
helm install willy oci://ghcr.io/a-h-i/charts/willy --version 0.1.0 --namespace willy --create-namespace -f my-values.yaml
```

The chart in the repository is unreleased (version `0.0.0-dev`), so it refuses to render without `image.tag`: `sha-<commit>` for the commit you took it from, or `latest` for main.

```sh
helm install willy deploy/helm/willy --namespace willy --create-namespace -f my-values.yaml --set image.tag=sha-<commit>
```

The cluster needs:

- the CloudNativePG operator, unless `postgres.mode` is `external`, and its [Barman Cloud plugin](https://cloudnative-pg.io/plugin-barman-cloud/) for backups;
- a Gateway API implementation and a Gateway with an HTTPS listener for willy's host name, when the chart makes the route;
- a CNI that enforces NetworkPolicy, for the policies to mean anything.

### Values

| Value                                                                              | Meaning                                                                                                                                                                                                                                                                                 |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `origin`                                                                           | Required. The address users open, exactly as in the browser: `https://willy.example.com`, no path and no trailing slash. The chart refuses to render without it                                                                                                                         |
| `image.registry`, `image.tag`, `image.pullPolicy`                                  | Where `willy-api` and `willy-web` come from; the tag defaults to a released chart's version                                                                                                                                                                                             |
| `logLevel`, `metrics.podMonitor.enabled`                                           | As in [Logs and metrics](operating.md#logs-and-metrics); the PodMonitor scrapes the API's `/metrics`                                                                                                                                                                                    |
| `storage.endpoint`, `storage.bucket`, `storage.region`, `storage.credentials.name` | Required. The bucket's address as browsers reach it, its name and region, and the Secret holding its keys                                                                                                                                                                               |
| `storage.internalEndpoint`, `storage.virtualHosted`                                | The address the API calls when it differs from `endpoint`, and virtual-hosted-style URLs ([Object storage](operating.md#in-production))                                                                                                                                                 |
| `storage.cors.enabled`                                                             | On by default: a Job sets the bucket's CORS rule at each install and upgrade                                                                                                                                                                                                            |
| `postgres.mode`                                                                    | `cloudnativepg` (default) or `external`                                                                                                                                                                                                                                                 |
| `nats.seeds.existingSecret`                                                        | A Secret of your own holding the NATS seeds; empty lets the chart make one                                                                                                                                                                                                              |
| `oidc.*`, `passwordLogin`                                                          | Sign-in with an OIDC provider and the password switch, passed to the API as `WILLY_OIDC_*` and `WILLY_PASSWORD_LOGIN` ([Sign-in with OIDC](operating.md#sign-in-with-oidc)). Register the redirect URI `<origin>/api/auth/oidc/callback` at the provider. `oidc.issuer` must be `https` |
| `route.enabled`, `route.parentRefs`                                                | An `HTTPRoute` for the origin's host on the Gateways named; `origin` must then be `https`. Requests time out after 60 s, except the NATS WebSocket at `/nats`, which has no timeout                                                                                                     |
| `networkPolicy.*`, `podLabels`, `componentPodLabels.*`                             | See [Network policies](#network-policies)                                                                                                                                                                                                                                               |
| `webService.selectorLabels`                                                        | Labels on the dashboard's pods and in its Service's selector, for a gateway that reaches only pods with a label of its own. Setting it on a running release leaves the Service without endpoints until the new dashboard pod is ready                                                   |
| `resources.api`, `.background`, `.web`, `.nats`, `.jobs`, `.postgres`              | Requests and limits of each container; `.postgres` is the Postgres container of CloudNativePG's pods                                                                                                                                                                                    |

[`values.yaml`](../deploy/helm/willy/values.yaml) lists every value with its default. Objects the chart makes are named `<name>-api`, `<name>-postgres` and so on, where `<name>` is the release name, with `-willy` added unless it already contains `willy`.

### Secrets

Values never hold a secret: the chart reads existing Secrets by name. Create them in the release's namespace first.

| Secret                                           | Keys                                                                                                                             |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `storage.credentials.name`                       | `access-key-id`, `secret-access-key`                                                                                             |
| `oidc.clientSecret.name`                         | `oidc.clientSecret.key` (default `client-secret`)                                                                                |
| `postgres.external.secret.name`                  | `postgres.external.secret.key` (default `uri`): a `postgres://` connection string                                                |
| `postgres.cloudnativepg.backup.credentials.name` | `access-key-id`, `secret-access-key`, and the region under `credentials.regionKey` when set                                      |
| `nats.seeds.existingSecret`                      | `WILLY_NATS_OPERATOR_SEED`, `WILLY_NATS_SYSTEM_SEED`, `WILLY_NATS_ACCOUNT_SEED`, `WILLY_NATS_SIGNING_SEED`, `WILLY_NATS_ACCOUNT` |

Without `nats.seeds.existingSecret`, a Job creates `<name>-nats-seeds` before the first install and never changes it, so upgrades keep the seeds and open dashboards stay connected. The Job runs before each install and upgrade, with a Role that may create Secrets in the namespace and read that one. The Secret is not part of the release: `helm uninstall` leaves it, and a new install in the namespace reuses it. To supply the seeds yourself, for example from a secrets manager, generate them once:

```sh
docker run --rm ghcr.io/a-h-i/willy-api:<tag> bun packages/api/src/cli/deploy-env.ts | grep '^WILLY_NATS_' > nats.env
kubectl -n willy create secret generic willy-nats --from-env-file=nats.env && rm nats.env
```

### Postgres

- `cloudnativepg`: the chart creates a CloudNativePG `Cluster` named `<name>-postgres` with a database `willy` (`postgres.cloudnativepg.instances`, `imageName`, `storage.size`, `storage.storageClass`, and `resources.postgres`). The operator makes its password once, in the Secret `<name>-postgres-app`. The cluster is kept on `helm uninstall`, data included; delete it with `kubectl delete cluster <name>-postgres` when you mean to.
- Backups, with `postgres.cloudnativepg.backup.enabled`: an `ObjectStore` for `destinationPath` at `endpointURL` with the keys in `credentials.name`, WAL archiving, and a `ScheduledBackup` on `schedule` (six fields, seconds first) kept for `retention`. The Barman Cloud plugin reads the store's region only from a Secret: put it in the backup Secret beside the keys and name its key in `credentials.regionKey`. `immediate: true` also takes a base backup as soon as the `ScheduledBackup` is created. The chart's tests only render these objects; run one backup after installing and check that it lands:

  ```sh
  kubectl cnpg backup <name>-postgres --method plugin --plugin-name barman-cloud.cloudnative-pg.io
  kubectl get backups
  ```

- `external`: the connection string comes from `postgres.external.secret`. The database needs the `pg_trgm` extension, or a user allowed to create it; the API applies its migrations when it starts.

### Object storage

willy needs a bucket of its own: the CORS Job replaces the bucket's CORS rules with one that lets the origin's browsers upload. Turn `storage.cors.enabled` off to manage the rule yourself; it must allow `PUT` from the origin with any header. Any S3-compatible store works (AWS S3, Hetzner Object Storage, Garage, MinIO); set `storage.region` to the store's region.

### Network policies

With `networkPolicy.enabled` (the default), each pod the chart makes gets a standard `networking.k8s.io/v1` NetworkPolicy that denies everything it does not need:

| Pods                     | In                                                               | Out                                                |
| ------------------------ | ---------------------------------------------------------------- | -------------------------------------------------- |
| Dashboard                | `networkPolicy.ingressFrom` on 8080                              | API 8787, NATS 8080, DNS                           |
| API                      | the dashboard on 8787                                            | Postgres 5432, NATS 4222, DNS, the internet on 443 |
| Background worker        | nothing                                                          | Postgres 5432, NATS 4222, DNS                      |
| NATS                     | the API and the background worker on 4222, the dashboard on 8080 | nothing                                            |
| CORS Job                 | nothing                                                          | DNS, the internet on 443                           |
| Postgres (CloudNativePG) | the API and background worker, the operator, its own instances   | not restricted                                     |

- `networkPolicy.ingressFrom` holds NetworkPolicy peers, usually your gateway's namespace and pods. Empty lets any source reach the dashboard.
- "The internet on 443" reaches the bucket and the OIDC issuer: any IPv4 or IPv6 address outside `networkPolicy.internetEgress.exceptCIDRs` (default the private and link-local ranges of both families). Add your cluster's pod and service ranges when they differ. A store on another port, or inside the cluster, needs a policy of your own.
- `networkPolicy.internetEgress.enabled: false` drops the internet rule; then add your own egress policies (FQDN policies of your CNI, for example) for the pods labelled with `podLabels`. `podLabels` reach every pod the chart makes, the hook Jobs' and CloudNativePG's included.
- `componentPodLabels` label one component's pods only: `api`, `background`, `web`, `nats`, `nats-seeds` and `storage-cors`, as in their `app.kubernetes.io/component`, and `postgres` for CloudNativePG's pods. A key there wins over the same key in `podLabels`. Use them to give a label only to the pods that need what it grants, such as `api`, `storage-cors` and `postgres` for the bucket.
- Postgres pods' egress is yours to restrict: they reach the Kubernetes API and, with backups, the backup bucket.
- The NATS seeds Job is outside the chart's policies: it calls the Kubernetes API.
- An egress policy of yours that selects pods by `podLabels` also selects the NATS seeds Job and the Postgres pods, and then denies them everything it does not allow. Let those pods reach DNS and the Kubernetes API too, or select only the components you mean with `app.kubernetes.io/component`.
- Prometheus scraping the API's `/metrics` needs a policy letting it in on 8787.
- With `postgres.mode: external`, the API and background worker may reach port 5432 anywhere.

### Upgrading on Kubernetes

Read the release notes of every version between yours and the new one, then run `helm upgrade` with the new `--version` and the same values:

```sh
helm upgrade willy oci://ghcr.io/a-h-i/charts/willy --version 0.2.0 --namespace willy -f my-values.yaml
```

Leave `image.tag` unset, so the images follow the chart's version. The API and the background worker stop before their new versions start, and the API applies migrations as it starts ([Upgrading](operating.md#upgrading)); the new background worker waits until the database holds every migration of its image. NATS restarts empty and dashboards reconnect.

## Connect a worker to a hosted willy

Workers run where the models are: on your workstation, with your own Ollama or API keys. A worker reaches a hosted willy through its address, like the dashboard:

1. In the dashboard, Settings, Worker tokens, create a token.
2. Start a worker with the hosted address plus `/api`:

   ```sh
   WILLY_API_URL=https://willy.example.com/api WILLY_WORKER_TOKEN=<token> bun run worker
   ```

   or the worker image (`ghcr.io/a-h-i/willy-worker`) with the same two variables and the provider keys it should use ([Worker variables](operating.md#worker-variables)).

Ollama and the API keys stay on the workstation; willy sends the worker jobs and receives their results.

## Other runtimes

On Docker without compose, or on Kubernetes without the chart, run the same containers with the same variables:

- The API listens on `0.0.0.0:8787` and answers `GET /health`. Run one at a time ([Upgrading](operating.md#upgrading)).
- The background worker is the API image with the command `bun packages/api/src/background.ts`.
- The web image listens on `8080` and answers `GET /healthz`. It proxies to `api:8787` and `nats:8080`; set `WILLY_API_UPSTREAM` and `WILLY_NATS_WS_UPSTREAM` (`host:port`) to point it elsewhere.
- `bun packages/api/src/cli/deploy-init.ts --nats-conf <file> --garage-admin <url>` in the API image writes NATS's configuration (from `WILLY_NATS_*_SEED` and `WILLY_WEB_ORIGIN`) and sets the bucket's CORS rule through Garage's admin API (with `WILLY_S3_ADMIN_TOKEN` and `WILLY_S3_BUCKET`); each flag is optional.
- `--wait-migrations` waits until the database at `DATABASE_URL` holds every migration the image ships; the chart's background worker runs it before it starts.
- `--nats-secret <name> --instance <release>` creates a Kubernetes Secret of fresh NATS seeds, labelled with the release, through the in-cluster API when it does not exist, and never changes an existing one; the chart's seeds Job runs it.
- With another S3-compatible store, set `WILLY_S3_*` as in [Object storage](operating.md#in-production) and use `--s3-cors` instead of `--garage-admin`: it sets the CORS rule over the S3 API with the bucket's own keys, at `WILLY_S3_INTERNAL_ENDPOINT` when set. It replaces the bucket's CORS rules, so give willy a bucket of its own.
- The worker needs `WILLY_API_URL` and `WILLY_WORKER_TOKEN`.

## Building the images

```sh
docker build --target api -t willy-api .
docker build --target web -t willy-web .
docker build --target worker -t willy-worker .
```

Then run the stack with `WILLY_IMAGE_PREFIX=willy WILLY_VERSION=latest`. The dashboard in the web image calls the API at `/api` on its own address.
