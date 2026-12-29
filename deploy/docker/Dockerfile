# syntax=docker/dockerfile:1.7
# Threebot and T3 Code in one container, for a Linux VPS. Build from the repository root:
#
#   THREEBOT_PASSWORD='a long passphrase' docker compose -f deploy/docker/docker-compose.yml up -d --build
#
# - Runs as an unprivileged user (uid 10001), never root.
# - Everything that must survive a rebuild lives in that user's home, a named volume: Threebot's data
#   (THREEBOT_HOME=~/.threebot), T3 Code and its state (~/.t3), and the AI tools' sign-ins.
# - T3 Code is installed into the volume on first start by `threebot up --no-service`, the same way it
#   is on a bare server, and Bots run their tools inside this container.
# - Updates: rebuild the image (`git pull` and `up -d --build`). `threebot update` doesn't apply here.

ARG NODE_VERSION=24

# ---- build: the web app and the same server tree a release tarball ships ----
FROM node:${NODE_VERSION}-bookworm-slim AS build
WORKDIR /src
COPY web/package.json web/package-lock.json web/
RUN npm ci --prefix web --no-audit --no-fund
COPY . .
RUN npm run build --prefix web \
 && node scripts/release-files.mts stage /out \
 && cp package.json /out/package.json \
 && cp server/package-lock.json /out/server/package-lock.json \
 && npm ci --prefix /out/server --omit=dev --no-audit --no-fund \
 && node scripts/release-files.mts verify /out/server

# ---- runtime ----
FROM node:${NODE_VERSION}-bookworm-slim
# git: Bots and the AI tools use it. curl: T3 Code's installer. tini: a real PID 1 that reaps children.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git procps tini \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --create-home --uid 10001 --user-group --shell /bin/bash threebot

COPY --from=build --chown=root:root /out /opt/threebot

COPY --chmod=0755 <<'SH' /usr/local/bin/threebot
#!/bin/sh
exec node /opt/threebot/server/cli.mjs "$@"
SH

COPY --chmod=0755 <<'SH' /usr/local/bin/threebot-entrypoint
#!/bin/sh
set -eu
mkdir -p "$THREEBOT_HOME/logs"
# Listening beyond loopback with no password would hand anyone who reaches the port your agents.
case "$HOST" in
  127.0.0.1|localhost|::1) ;;
  *)
    if [ -z "${BOT_PASSWORD:-}" ] && ! grep -qs '"password"' "$THREEBOT_HOME/bots/.botapp/access.json"; then
      echo "threebot-entrypoint: HOST=$HOST needs a password. Set BOT_PASSWORD (docker-compose.yml reads THREEBOT_PASSWORD)." >&2
      exit 1
    fi
    ;;
esac
# Idempotent: writes ~/.threebot/.env and the T3 token the first time (installing T3 Code into the
# volume), and on every start makes sure T3 Code is running (a detached `t3 serve`, since a
# container has no service manager). If that fails (say, a slow download), the gateway still starts:
# its Setup Guide retries, and the next container start runs this again.
threebot up --no-service --no-open --port "$PORT" \
  || echo "threebot-entrypoint: T3 Code setup didn't finish; starting the gateway anyway (open the app's Setup Guide, or restart the container to retry)." >&2
# The gateway in the foreground, so `docker stop` reaches it and the container dies with it.
exec threebot serve
SH

USER threebot
WORKDIR /home/threebot
# HOST=0.0.0.0: listen on the container's interface; docker-compose.yml publishes it on the host's
# loopback only, and requires a password.
# NPM_CONFIG_PREFIX: `npm install -g` (the AI tools' CLIs) goes into the volume, as this user, and survives rebuilds.
ENV HOME=/home/threebot \
    THREEBOT_HOME=/home/threebot/.threebot \
    NPM_CONFIG_PREFIX=/home/threebot/.local \
    PATH=/home/threebot/.local/bin:/home/threebot/.t3/bin:$PATH \
    HOST=0.0.0.0 \
    PORT=3780

EXPOSE 3780
# /api/health answers without signing in. node instead of curl: the check needs nothing extra.
HEALTHCHECK --interval=30s --timeout=5s --start-period=180s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3780)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/threebot-entrypoint"]
