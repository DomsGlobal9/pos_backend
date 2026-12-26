# ScaleEzy POS server (backend), for the owner's own server. Prepared 26 Dec 2026, NOT in git yet.
# Put this file and .dockerignore at the ROOT of the backend repo (pos_backend), then build there:
#
#   the server:      docker build --build-arg RENDER_GIT_COMMIT=$(git rev-parse HEAD) -t pos-backend .
#   the migrator:    docker build --target migrate -t pos-backend-migrate .
#                    docker run --rm --env-file pos.env pos-backend-migrate      (= prisma migrate deploy)
#
# The image build never touches a database and never runs `prisma migrate deploy`; the migrator is a
# separate image, run by the deploy after the backup (and only when the user says yes, if not "plain").
#
# Node: 22 (what the code is built and tested with, v22.16). If Render's build log says
# "Using Node.js version X", set NODE_VERSION to X before the first build.

ARG NODE_VERSION=22.16.0

FROM node:${NODE_VERSION}-bookworm-slim AS base
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates tini \
 && rm -rf /var/lib/apt/lists/*

# ---- build: all dependencies, Prisma client, TypeScript -> dist --------------------------------------
FROM base AS build
COPY package.json package-lock.json ./
COPY prisma ./prisma
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
# The package's own "build" script also runs `prisma migrate deploy`: on purpose not used here.
RUN npx prisma generate && npx tsc -p tsconfig.json

# ---- migrate: the same files plus the prisma CLI; its only job is `prisma migrate deploy` ------------
FROM build AS migrate
USER node
CMD ["npx", "prisma", "migrate", "deploy"]

# ---- prune: production dependencies only, keeping the generated Prisma client -----------------------
FROM build AS prune
RUN cp -r node_modules/.prisma /tmp/prisma-client \
 && npm prune --omit=dev \
 && rm -rf node_modules/.prisma && cp -r /tmp/prisma-client node_modules/.prisma \
 && npm cache clean --force

# ---- run --------------------------------------------------------------------------------------------
FROM base AS run
ENV NODE_ENV=production \
    PORT=4007 \
    TZ=Asia/Kolkata
ARG RENDER_GIT_COMMIT=""
ENV RENDER_GIT_COMMIT=${RENDER_GIT_COMMIT}
COPY --from=prune --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./
COPY --chown=node:node prisma ./prisma
# Fonts for the bill PDFs: dist/services/receipts/invoice.js reads ../../../assets/fonts = /app/assets/fonts.
COPY --chown=node:node assets ./assets
USER node
EXPOSE 4007
# Liveness only, no database: any HTTP answer below 500 means the process is up and serving.
# (GET /api/v1/health checks the database and answers 503 when it is down: use that for alerts, not restarts.)
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4007)+'/api/v1/__alive').then(r=>process.exit(r.status<500?0:1)).catch(()=>process.exit(1))"
# tini passes SIGTERM on, so the server finishes in-flight bills (it waits up to 10 s). Give `docker stop` 15 s or more.
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/server.js"]
