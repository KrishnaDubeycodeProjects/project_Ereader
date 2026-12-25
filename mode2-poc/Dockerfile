# Production Multi-Stage Linux Worker for Mode 2 Server-Side Pre-Pagination
# CI Supply-Chain Pinning:
#   Before production rollout, replace each FROM tag below with its immutable @sha256 digest:
#     FROM rust:bookworm@sha256:<digest> AS rust-builder
#     FROM node:22-bookworm-slim@sha256:<digest> AS node-builder
#     FROM debian:bookworm-slim@sha256:<digest> AS runtime
#   and pass --build-arg CFT_SHA256=<chrome-headless-shell-zip-sha256>.
#   (CFT_SHA256 is required by default; ALLOW_UNVERIFIED_CFT=1 is strictly for local dev.)

# Stage 1: Build pure-Rust prepag-cli binary
FROM rust:bookworm AS rust-builder
WORKDIR /build
COPY plan-d/crates/epub-core plan-d/crates/epub-core
COPY mode2-poc/Cargo.toml mode2-poc/Cargo.toml
COPY mode2-poc/crates mode2-poc/crates
RUN cargo build --release --manifest-path mode2-poc/Cargo.toml

# Stage 2: Install Node worker production dependencies cleanly
FROM node:22-bookworm-slim AS node-builder
WORKDIR /build/mode2-poc
COPY mode2-poc/package.json mode2-poc/package-lock.json* ./
RUN if [ -f package-lock.json ]; then npm ci --omit=dev; else npm install --omit=dev --no-audit --no-fund; fi

# Stage 3: Minimal air-gapped runtime with pinned chrome-headless-shell, fonts, Node & prepag-cli
FROM debian:bookworm-slim AS runtime

ARG CFT_VERSION=159.0.8154.112
ARG CFT_SHA256=""
ARG ALLOW_UNVERIFIED_CFT=0
ENV LANG=C.UTF-8 LC_ALL=C.UTF-8 TZ=UTC NODE_ENV=production

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl unzip tini qpdf fontconfig \
      libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 \
      libdbus-1-3 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 \
      libxrandr2 libgbm1 libasound2 libpango-1.0-0 libcairo2 libexpat1 \
      fonts-liberation fonts-noto-core fonts-noto-cjk fonts-noto-color-emoji \
    && fc-cache -fv \
    && rm -rf /var/lib/apt/lists/*

# Install pinned chrome-headless-shell (CFT_SHA256 required unless ALLOW_UNVERIFIED_CFT=1)
RUN if [ -z "${CFT_SHA256}" ] && [ "${ALLOW_UNVERIFIED_CFT}" != "1" ]; then \
      echo "ERROR: CFT_SHA256 build arg is required (or set ALLOW_UNVERIFIED_CFT=1 for dev)" >&2; \
      exit 1; \
    fi \
    && curl -fsSL "https://storage.googleapis.com/chrome-for-testing-public/${CFT_VERSION}/linux64/chrome-headless-shell-linux64.zip" -o /tmp/chs.zip \
    && if [ -n "${CFT_SHA256}" ]; then echo "${CFT_SHA256}  /tmp/chs.zip" | sha256sum -c -; fi \
    && unzip -q /tmp/chs.zip -d /opt \
    && rm /tmp/chs.zip \
    && ln -s /opt/chrome-headless-shell-linux64/chrome-headless-shell /usr/local/bin/chrome-headless-shell

# Copy Node.js runtime, compiled Rust CLI, worker scripts, production deps, and WASM core
COPY --from=node-builder /usr/local/bin/node /usr/local/bin/node
COPY --from=rust-builder /build/mode2-poc/target/release/prepag-cli /usr/local/bin/prepag-cli
COPY --from=node-builder /build/mode2-poc/node_modules /opt/prepag/mode2-poc/node_modules
COPY mode2-poc/package.json /opt/prepag/mode2-poc/package.json
COPY mode2-poc/worker /opt/prepag/mode2-poc/worker
COPY pkg/dom /opt/prepag/pkg/dom

ENV CHROME_HEADLESS_SHELL=/usr/local/bin/chrome-headless-shell
RUN useradd -ms /bin/sh prepag \
    && mkdir -p /var/lib/prepag \
    && chown -R prepag:prepag /var/lib/prepag /opt/prepag

USER prepag
WORKDIR /var/lib/prepag

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["sh", "-c", "node -v >/dev/null && test -x /usr/local/bin/prepag-cli && test -r /opt/prepag/mode2-poc/worker/render-book.mjs"]

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["prepag-cli", "--help"]
