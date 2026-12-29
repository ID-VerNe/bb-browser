FROM node:22-bookworm-slim AS builder

ARG NPM_REGISTRY=https://registry.npmjs.org
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
ENV COREPACK_NPM_REGISTRY="${NPM_REGISTRY}"

WORKDIR /src

RUN corepack enable && corepack prepare pnpm@12.29.0 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml turbo.json tsconfig.base.json tsup.config.ts ./
COPY packages/cli/package.json packages/cli/
COPY packages/daemon/package.json packages/daemon/
COPY packages/shared/package.json packages/shared/

RUN pnpm install --frozen-lockfile --registry="${NPM_REGISTRY}"

COPY packages/ packages/
COPY web/ web/

RUN pnpm build && \
    rm -rf node_modules && \
    pnpm install --prod --frozen-lockfile --ignore-scripts --offline --registry="${NPM_REGISTRY}"

FROM node:22-bookworm-slim

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

ARG APT_MIRROR=deb.debian.org

# Chrome + bb-viewer + Xvfb runtime dependencies
# Xvfb provides a virtual framebuffer so Chrome runs in headed mode.
# Headed Chrome is required because --headless=new on Linux lacks full
# GUI APIs (WebGL, plugins, screen info) that anti-bot systems detect.
# hadolint ignore=DL3008
RUN if [ "${APT_MIRROR}" != "deb.debian.org" ]; then \
      sed -i "s|deb.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources 2>/dev/null || true; \
      sed -i "s|deb.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list 2>/dev/null || true; \
    fi && \
    apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl unzip fonts-noto-cjk fonts-noto-color-emoji \
    libnss3 libxss1 libasound2 libatk-bridge2.0-0 libgtk-3-0 libdrm2 \
    libgbm1 libx11-xcb1 libxcomposite1 libxdamage1 libxrandr2 \
    libpango-1.0-0 libcairo2 libcups2 libdbus-1-3 libexpat1 \
    libxext6 libxfixes3 libxkbcommon0 libatspi2.0-0 \
    libvpx7 libturbojpeg0 \
    xauth xvfb \
    && mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

ARG BB_VIEWER_BASE_URL=https://pinix-blobs-1251447449.cos.ap-beijing.myqcloud.com/releases/bb-viewer
ARG BB_VIEWER_VERSION=2026.0526
ARG BB_VIEWER_FALLBACK_REF=latest
ARG BB_VIEWER_LINUX_AMD64_SHA256=c2934ea3cd4280008fc0381e9dfd528864128227728024d503777f8f21ef6f51
ARG CHROME_VERSION=149.0.7827.22
ARG CHROME_LINUX64_SHA256=69d3de016c1e6e0483fe0d78954b66f46fd4404cb5900978a28df22657071194

# Pre-install bb-viewer (pre-compiled binary from COS, version-pinned and SHA-256 verified).
# Prefer the versioned path and fall back to BB_VIEWER_FALLBACK_REF only if the versioned
# path is absent on COS; bytes are always verified against BB_VIEWER_LINUX_AMD64_SHA256.
RUN mkdir -p /data/bin && \
    (curl -fsSL -o /tmp/bb-viewer \
      "${BB_VIEWER_BASE_URL}/${BB_VIEWER_VERSION}/bb-viewer-linux-amd64" || \
     curl -fsSL -o /tmp/bb-viewer \
      "${BB_VIEWER_BASE_URL}/${BB_VIEWER_FALLBACK_REF}/bb-viewer-linux-amd64") && \
    (echo "${BB_VIEWER_LINUX_AMD64_SHA256}  /tmp/bb-viewer" | sha256sum -c - || { rm -f /tmp/bb-viewer; exit 1; }) && \
    mv /tmp/bb-viewer /data/bin/bb-viewer && \
    chmod 755 /data/bin/bb-viewer && \
    test -x /data/bin/bb-viewer && test -s /data/bin/bb-viewer && \
    chown -R node:node /data

# Pre-install Chrome for Testing (avoids runtime download, version-pinned and SHA-256 verified).
# Try COS mirror first, fall back to Google CDN.
RUN mkdir -p /data/browser && \
    (curl -fsSL -o /tmp/chrome.zip \
      "https://pinix-blobs-1251447449.cos.ap-beijing.myqcloud.com/releases/chrome/${CHROME_VERSION}/chrome-linux64.zip" || \
     curl -fsSL -o /tmp/chrome.zip \
      "https://storage.googleapis.com/chrome-for-testing-public/${CHROME_VERSION}/linux64/chrome-linux64.zip") && \
    (echo "${CHROME_LINUX64_SHA256}  /tmp/chrome.zip" | sha256sum -c - || { rm -f /tmp/chrome.zip; exit 1; }) && \
    unzip -q /tmp/chrome.zip -d /data/browser && \
    chmod 755 /data/browser/chrome-linux64/chrome && \
    test -x /data/browser/chrome-linux64/chrome && test -s /data/browser/chrome-linux64/chrome && \
    echo "${CHROME_VERSION}" > /data/browser/version && \
    rm /tmp/chrome.zip && \
    chown -R node:node /data/browser && \
    chown node:node /app

# Copy lockfile-pinned production dependencies before built application files
# so source-only edits reuse the dependency layer without touching /data.
COPY --chown=node:node --from=builder /src/node_modules ./node_modules
COPY --chown=node:node --from=builder /src/dist ./dist
COPY --chown=node:node --from=builder /src/web ./web
COPY --chown=node:node --from=builder /src/packages/shared/buildDomTree.js ./packages/shared/buildDomTree.js
COPY --chown=node:node --from=builder /src/package.json ./package.json

ENV NODE_ENV=production
ENV BB_BROWSER_HOME=/data
ENV DISPLAY=:99
ENV XAUTHORITY=/home/node/.Xauthority

EXPOSE 19824

# Start Xvfb (virtual framebuffer) with X11 authentication, then run daemon.
# Chrome launches in headed mode on the virtual display.
# Video stream still uses CDP screencast → bb-viewer → WebRTC.
COPY <<'ENTRYPOINT' /entrypoint.sh
#!/bin/sh
set -eu

DISPLAY="${DISPLAY:-:99}"
export DISPLAY

XAUTH_FILE="${XAUTHORITY:-${HOME:-/tmp}/.Xauthority}"
export XAUTHORITY="$XAUTH_FILE"
mkdir -p "$(dirname "$XAUTH_FILE")"
rm -f "$XAUTH_FILE"
touch "$XAUTH_FILE"
chmod 600 "$XAUTH_FILE"

COOKIE="$(mcookie 2>/dev/null || head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"
xauth -f "$XAUTH_FILE" add "$DISPLAY" . "$COOKIE"

Xvfb "$DISPLAY" -screen 0 1920x1080x24 -auth "$XAUTH_FILE" -nolisten tcp +render -noreset &
XVFB_PID=$!
# Wait for Xvfb to be ready
DISPLAY_NUM="${DISPLAY#:}"
DISPLAY_NUM="${DISPLAY_NUM%%.*}"
for i in 1 2 3 4 5 6 7 8 9 10; do
  if [ -S "/tmp/.X11-unix/X${DISPLAY_NUM}" ]; then break; fi
  sleep 0.5
done
# Port is pinned explicitly: EXPOSE below and any `-p host:19824` mapping depend
# on it, and an explicit --port disables the daemon's auto-fallback so a taken
# port fails loudly instead of silently moving off the mapped one.
exec node dist/daemon.js --port 19824 "$@"
ENTRYPOINT
RUN chmod +x /entrypoint.sh

# hadolint ignore=DL3066
USER node

ENTRYPOINT ["/entrypoint.sh"]
