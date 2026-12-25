FROM node:22-bookworm-slim

# Use China mirrors for apt
RUN sed -i 's|deb.debian.org|mirrors.aliyun.com|g' /etc/apt/sources.list.d/debian.sources 2>/dev/null; \
    sed -i 's|deb.debian.org|mirrors.aliyun.com|g' /etc/apt/sources.list 2>/dev/null; \
    true

# Chrome + bb-viewer + Xvfb runtime dependencies
# Xvfb provides a virtual framebuffer so Chrome runs in headed mode.
# Headed Chrome is required because --headless=new on Linux lacks full
# GUI APIs (WebGL, plugins, screen info) that anti-bot systems detect.
RUN apt-get update && apt-get install -y --no-install-recommends \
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

ARG BB_VIEWER_VERSION=2026.0526
ARG BB_VIEWER_LINUX_AMD64_SHA256=c2934ea3cd4280008fc0381e9dfd528864128227728024d503777f8f21ef6f51
ARG CHROME_VERSION=149.0.7827.22
ARG CHROME_LINUX64_SHA256=69d3de016c1e6e0483fe0d78954b66f46fd4404cb5900978a28df22657071194

# Pre-install bb-viewer (pre-compiled binary from COS, version-pinned and SHA-256 verified)
RUN mkdir -p /data/bin && \
    curl -fsSL -o /tmp/bb-viewer \
      "https://pinix-blobs-1251447449.cos.ap-beijing.myqcloud.com/releases/bb-viewer/${BB_VIEWER_VERSION}/bb-viewer-linux-amd64" && \
    (echo "${BB_VIEWER_LINUX_AMD64_SHA256}  /tmp/bb-viewer" | sha256sum -c - || { rm -f /tmp/bb-viewer; exit 1; }) && \
    mv /tmp/bb-viewer /data/bin/bb-viewer && \
    chmod 755 /data/bin/bb-viewer && \
    test -x /data/bin/bb-viewer && test -s /data/bin/bb-viewer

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
    rm /tmp/chrome.zip

# Copy built daemon and install runtime deps
COPY dist/ ./dist/
COPY web/ ./web/
COPY package.json ./
RUN (npm install --omit=dev --ignore-scripts --registry=https://registry.npmmirror.com || \
     npm install --omit=dev --ignore-scripts) && \
    chown -R node:node /app /data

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

USER node

ENTRYPOINT ["/entrypoint.sh"]
