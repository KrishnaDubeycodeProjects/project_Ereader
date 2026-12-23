# Production Linux Worker for Mode 2 Server-Side Pre-Pagination
# Pin base image by @sha256 digest in CI before production rollout.
FROM debian:bookworm-slim AS runtime

ARG CFT_VERSION=159.0.8154.112
ENV LANG=C.UTF-8 LC_ALL=C.UTF-8 TZ=UTC

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl unzip tini qpdf fontconfig \
      libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 \
      libdbus-1-3 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 \
      libxrandr2 libgbm1 libasound2 libpango-1.0-0 libcairo2 libexpat1 \
      fonts-liberation fonts-noto-core fonts-noto-cjk fonts-noto-color-emoji \
    && fc-cache -fv \
    && rm -rf /var/lib/apt/lists/*

# Install pinned chrome-headless-shell (verify SHA-256 checksum in CI)
RUN curl -fsSL "https://storage.googleapis.com/chrome-for-testing-public/${CFT_VERSION}/linux64/chrome-headless-shell-linux64.zip" -o /tmp/chs.zip \
    && unzip -q /tmp/chs.zip -d /opt \
    && rm /tmp/chs.zip \
    && ln -s /opt/chrome-headless-shell-linux64/chrome-headless-shell /usr/local/bin/chrome-headless-shell

ENV CHROME_HEADLESS_SHELL=/usr/local/bin/chrome-headless-shell
RUN useradd -ms /bin/sh prepag
USER prepag
WORKDIR /var/lib/prepag

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["prepag-cli", "--help"]
