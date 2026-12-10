# syntax=docker/dockerfile:1.7
# Targets: api (also runs the background worker and the deploy commands), web, worker.

ARG BUN_IMAGE=oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643
ARG CADDY_IMAGE=caddy:2.11-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0
ARG UV_IMAGE=ghcr.io/astral-sh/uv:0.13.9@sha256:d3b601f0c7b118bc1753febf7c41cc80981df678445e0254284eecf84db79a7d

FROM ${UV_IMAGE} AS uv

# Workspace manifests only, so dependency layers survive source changes.
FROM ${BUN_IMAGE} AS manifests
WORKDIR /app
COPY package.json bun.lock ./
COPY packages/api/package.json packages/api/
COPY packages/harness/package.json packages/harness/
COPY packages/shared/package.json packages/shared/
COPY packages/web/package.json packages/web/
COPY packages/worker/package.json packages/worker/

# The dashboard is static files, so it is built once on the build machine's platform.
FROM --platform=$BUILDPLATFORM ${BUN_IMAGE} AS web-build
WORKDIR /app
COPY package.json bun.lock ./
COPY packages/api/package.json packages/api/
COPY packages/harness/package.json packages/harness/
COPY packages/shared/package.json packages/shared/
COPY packages/web/package.json packages/web/
COPY packages/worker/package.json packages/worker/
RUN bun install --frozen-lockfile
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY packages/api packages/api
COPY packages/web packages/web
RUN VITE_WILLY_API_URL=/api bun run web:build

FROM manifests AS api-deps
RUN bun install --frozen-lockfile --production --filter @willy/api

FROM manifests AS worker-deps
RUN bun install --frozen-lockfile --production --filter @willy/worker

FROM ${BUN_IMAGE} AS tools
ARG TARGETARCH
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl unzip \
  && rm -rf /var/lib/apt/lists/*
# name version sha256(amd64) sha256(arm64), from each release's checksums file.
RUN set -eu; mkdir /out; \
  while read -r name version amd64 arm64; do \
    case "$TARGETARCH" in amd64) sum="$amd64" ;; arm64) sum="$arm64" ;; *) exit 1 ;; esac; \
    file="${name}_${version}_linux_${TARGETARCH}.zip"; \
    curl -fsSL -o "/tmp/$file" "https://github.com/projectdiscovery/$name/releases/download/v$version/$file"; \
    echo "$sum  /tmp/$file" | sha256sum -c -; \
    unzip -q -o "/tmp/$file" "$name" -d /out; \
  done <<'EOF'
httpx 1.12.0 9d8439e8b6c9aa7d1e2314817a392e00d5178da3af5652f7475f88868f418f76 fd7b123c1dfbc3d69f19f524e4eebcd6ec06b9a6cbd56813c76f11645197331e
dnsx 1.3.1 438b964653056dd51dcfe614b1a16f8bced3cc48a1d27bc07cc6fdf2ef2a9533 dd657dd1ccee5e137eca2dbad0e97dbd067555f744adb97efcda774f1b2fbde1
subfinder 2.17.0 a39c3e5c7a26ef3c430915c4d6cbf7716a00f26769a75e9405aba796142eba37 24913d49dddc1d3a5e99a4a7580da5be980959b9415b96f52c4f7f4124392190
EOF

FROM ${BUN_IMAGE} AS trafilatura
COPY --from=uv /uv /usr/local/bin/uv
ENV UV_PYTHON_INSTALL_DIR=/opt/uv/python UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy
WORKDIR /app/tools/trafilatura
COPY tools/trafilatura/pyproject.toml tools/trafilatura/uv.lock ./
RUN uv sync --frozen --no-cache --managed-python

FROM ${BUN_IMAGE} AS api
ARG WILLY_BUILD_VERSION=""
ENV NODE_ENV=production WILLY_HOST=0.0.0.0 WILLY_PORT=8787 WILLY_BUILD_VERSION=${WILLY_BUILD_VERSION}
WORKDIR /app
COPY --from=api-deps /app ./
COPY packages/shared packages/shared
COPY packages/api/tsconfig.json packages/api/
COPY packages/api/src packages/api/src
COPY packages/api/drizzle packages/api/drizzle
RUN install -d -o bun -g bun /nats
USER bun
EXPOSE 8787
HEALTHCHECK --interval=10s --timeout=3s --start-period=60s --retries=3 \
  CMD ["bun", "-e", "const r = await fetch(`http://127.0.0.1:${process.env.WILLY_PORT}/health`).catch(() => null); process.exit(r?.ok ? 0 : 1)"]
CMD ["bun", "packages/api/src/index.ts"]

FROM ${CADDY_IMAGE} AS web
RUN addgroup -S -g 10001 willy && adduser -S -D -H -u 10001 -G willy willy \
  && install -d -o willy -g willy /data /config
COPY deploy/Caddyfile /etc/caddy/Caddyfile
COPY --from=web-build /app/packages/web/dist /srv
USER willy
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD ["wget", "-q", "-O", "/dev/null", "http://127.0.0.1:8080/healthz"]

FROM ${BUN_IMAGE} AS worker
ARG WILLY_BUILD_VERSION=""
ENV NODE_ENV=production WILLY_BUILD_VERSION=${WILLY_BUILD_VERSION} \
  WILLY_WORKER_CACHE_DIR=/var/cache/willy \
  UV_PYTHON_INSTALL_DIR=/opt/uv/python UV_NO_CACHE=1 UV_PYTHON_DOWNLOADS=never \
  PATH=/app/tools/bin:$PATH
WORKDIR /app
COPY --from=tools /out/ /usr/local/bin/
COPY --from=uv /uv /usr/local/bin/uv
COPY --from=trafilatura /opt/uv/python /opt/uv/python
COPY --from=trafilatura /app/tools/trafilatura tools/trafilatura
COPY tools/trafilatura/extract.py tools/trafilatura/
COPY tools/bin tools/bin
COPY --from=worker-deps /app ./
COPY packages/shared packages/shared
COPY packages/harness/tsconfig.json packages/harness/
COPY packages/harness/src packages/harness/src
COPY packages/worker/tsconfig.json packages/worker/
COPY packages/worker/src packages/worker/src
RUN install -d -o bun -g bun /var/cache/willy
USER bun
VOLUME /var/cache/willy
CMD ["bun", "packages/worker/src/index.ts"]
