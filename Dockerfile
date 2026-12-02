# Notflix in one container: the web server (Node.js) and the media engine (.NET + FFmpeg).
# Build:  docker compose build      Run:  docker compose up -d      (see docs/DOCKER.md)

# --- media engine ---------------------------------------------------------------------------------
FROM mcr.microsoft.com/dotnet/sdk:10.0 AS engine
WORKDIR /src
COPY services/media-engine/src/Notflix.MediaEngine/ ./Notflix.MediaEngine/
RUN dotnet publish Notflix.MediaEngine -c Release -o /out --nologo

# --- web app --------------------------------------------------------------------------------------
FROM node:22-bookworm-slim AS web
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npx next build && npm prune --omit=dev --no-audit --no-fund

# --- runtime --------------------------------------------------------------------------------------
FROM mcr.microsoft.com/dotnet/aspnet:10.0
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg tini ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY --from=web /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
COPY --from=web /app/package.json /app/server.mjs /app/next.config.ts /app/tsconfig.json ./
COPY --from=web /app/node_modules ./node_modules
COPY --from=web /app/.next ./.next
COPY --from=web /app/public ./public
COPY --from=web /app/src ./src
COPY --from=web /app/scripts ./scripts
COPY --from=engine /out ./engine
COPY docker/entrypoint.sh /usr/local/bin/notflix-entrypoint
RUN sed -i 's/\r$//' /usr/local/bin/notflix-entrypoint && chmod 755 /usr/local/bin/notflix-entrypoint && mkdir -p /data

# Settings, accounts, profiles, credentials and the video cache all live in /data (a volume).
ENV NODE_ENV=production NOTFLIX_DATA_DIR=/data NEXT_TELEMETRY_DISABLED=1
VOLUME ["/data"]
EXPOSE 8420
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.NOTFLIX_CONTAINER_PORT||8420)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/notflix-entrypoint"]
