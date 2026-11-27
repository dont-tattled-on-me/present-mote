# syntax=docker/dockerfile:1
# Presentation controller with an optional Tailscale daemon, so the node can
# join your tailnet and expose itself via Tailscale Funnel.
#
#   docker buildx build --platform linux/arm64,linux/amd64 -t pres-controller .
#
# Tailscale is only started when TAILSCALE_AUTHKEY is set at runtime.

# Base toolchain: shell + static tailscale + static bun (all prebuilt per arch,
# so cross builds need no cross toolchain).
FROM --platform=$BUILDPLATFORM debian:12-slim AS tools
ARG BUN_VERSION=1.3.14
ARG TAILSCALE_VERSION=1.104.7
ARG TARGETARCH
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl unzip tar \
 && rm -rf /var/lib/apt/lists/*
RUN set -eux; \
    case "$TARGETARCH" in \
      arm64) BUNARCH=aarch64; TSARCH=arm64 ;; \
      amd64) BUNARCH=x64; TSARCH=amd64 ;; \
      *) echo "unsupported TARGETARCH $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    curl -fsSL "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-${BUNARCH}.zip" -o bun.zip; \
    unzip -q bun.zip "bun-linux-${BUNARCH}/bun" -d /tmp/bun; \
    install -m 755 /tmp/bun/bun-linux-${BUNARCH}/bun /usr/local/bin/bun; \
    rm -rf /tmp/bun bun.zip; \
    curl -fsSL "https://pkgs.tailscale.com/stable/tailscale_${TAILSCALE_VERSION}_${TSARCH}.tgz" -o ts.tgz; \
    tar -xzf ts.tgz; \
    install -m 755 tailscale_${TAILSCALE_VERSION}_${TSARCH}/tailscaled /usr/local/bin/tailscaled; \
    install -m 755 tailscale_${TAILSCALE_VERSION}_${TSARCH}/tailscale /usr/local/bin/tailscale; \
    rm -rf ts.tgz tailscale_${TAILSCALE_VERSION}_${TSARCH}
# App build for the target platform (native prebuilds land in node_modules).
FROM debian:12-slim AS build
COPY --from=tools /usr/local/bin/bun /usr/local/bin/bun
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd -g 1001 app \
 && useradd -r -u 1001 -g 1001 app
COPY --chown=app:app package.json bun.lock* ./
RUN --chown=app:app bun install
COPY --chown=app:app tsconfig.json vite.config.ts ./
COPY --chown=app:app src ./src
COPY index.html ./
RUN --chown=app:app bun run build

# Runtime
FROM debian:12-slim AS runtime
ENV PORT=3000
COPY --from=tools /usr/local/bin/bun /usr/local/bin/bun
COPY --from=tools /usr/local/bin/tailscaled /usr/local/bin/tailscaled
COPY --from=tools /usr/local/bin/tailscale /usr/local/bin/tailscale
RUN groupadd -g 1001 app \
 && useradd -r -u 1001 -g 1001 -d /var/lib/tailscale app \
 && useradd -r -u 1002 -g 1002 tailscale \
 && mkdir -p /var/lib/tailscale /app/uploads
COPY --from=build --chown=app:app /app /app
COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh
VOLUME ["/var/lib/tailscale", "/app/uploads"]
EXPOSE 3000
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
