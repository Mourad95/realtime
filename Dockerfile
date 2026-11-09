# syntax=docker/dockerfile:1

# Alpine, et non Debian slim : le socle représentait les deux tiers de l'image
# (337 MB pour 115 MB de node_modules et 148 KB de dist, mesuré le 2026-09-11).
# Aucune dépendance native ici — NestJS, Fastify, ioredis et rxjs sont du JS pur
# — donc rien qui dépende de la glibc.
#
# Tag + digest : le tag seul peut être re-poussé, le digest fige l'image.
# Mettre à jour après :
#   docker pull node:26.13.0-alpine && \
#   docker inspect --format '{{index .RepoDigests 0}}' node:26.13.0-alpine
# ⚠️ Le digest est répété littéralement dans chaque FROM, à dessein. Le passer
# par un `ARG` global le rendrait surchargeable (`--build-arg NODE_IMAGE=…`),
# ce qui annulerait la reproductibilité que ce pin existe pour garantir. Toutes
# les occurrences doivent rester identiques.

# ─────────────────────────────────────────────────────────────────────────────
# base — pnpm. Sert aux stages d'installation, PAS à l'image finale.
# ─────────────────────────────────────────────────────────────────────────────
FROM node:26.13.0-alpine@sha256:8996bb5821d62a8fd9bb27c1cb07462f3fdce6e47d640c6a881ead0b064ce216 AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
WORKDIR /app
# Version de pnpm lue depuis `packageManager`, jamais codée en dur : un pin ici
# diverge en silence de ce qu'installe la CI — c'était le cas jusqu'au
# 2026-09-11 (image figée sur pnpm 10.30.3). Aligné sur hub/api et hub/front.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# pnpm : binaire autonome copié de l'image officielle (https://pnpm.io/docker). Node
# 25+ n'embarque plus Corepack (nodejs/node#57617). L'étiquette doit suivre
# `packageManager` : le test échoue le build sinon (lancé hors du projet, pour que
# pnpm ne bascule pas de lui-même vers la version de `packageManager`).
COPY --from=ghcr.io/pnpm/pnpm:12.18.0-alpine@sha256:937d5b248145cd59aaf3d78dd0fd45f95e65b942585c370a0a11d53ab937ed98 /opt/pnpm /opt/pnpm
RUN for bin in pnpm pn pnpx pnx; do ln -s "/opt/pnpm/$bin" "/usr/local/bin/$bin"; done && \
    ATTENDU=$(node -p "require('./package.json').packageManager.split('@')[1]") && \
    OBTENU=$(cd / && pnpm -v) && \
    { [ "$OBTENU" = "$ATTENDU" ] || { echo "pnpm $OBTENU dans l'image, $ATTENDU attendu (packageManager)"; exit 1; }; }

# ─────────────────────────────────────────────────────────────────────────────
# deps / build — dépendances de la seule app realtime, puis compilation.
# ─────────────────────────────────────────────────────────────────────────────
FROM base AS deps
COPY apps/realtime/package.json ./apps/realtime/
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --ignore-scripts --filter @ltm/realtime

FROM deps AS build
COPY apps/realtime/tsconfig.json ./apps/realtime/
COPY apps/realtime/src ./apps/realtime/src
RUN pnpm --filter @ltm/realtime run build

# ─────────────────────────────────────────────────────────────────────────────
# deploy — l'app autonome : `files` du package.json (dist, certs), package.json
# et SEULES ses dépendances de production, résolues depuis le lockfile du
# workspace. Remplace le stage `prod-deps` d'avant le workspace.
# ─────────────────────────────────────────────────────────────────────────────
FROM build AS deploy
# AC publiques de Redis (lot 3d), lues via REDIS_TLS_CA_FILE=certs/redis-ca-<env>.pem.
COPY apps/realtime/certs ./apps/realtime/certs
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm --filter @ltm/realtime --prod deploy --ignore-scripts /deploy

# ─────────────────────────────────────────────────────────────────────────────
# runtime — repart d'une base NUE : ni pnpm, ni PNPM_HOME.
# L'ancien `FROM base` embarquait tout cela dans l'image finale.
# ─────────────────────────────────────────────────────────────────────────────
FROM node:26.13.0-alpine@sha256:8996bb5821d62a8fd9bb27c1cb07462f3fdce6e47d640c6a881ead0b064ce216 AS runtime
WORKDIR /app
ENV NODE_ENV=production

# Correctifs Alpine postérieurs au digest épinglé (OpenSSL 3.5.7 → 3.5.8 au
# 2026-10-19), et retrait de npm et de yarn : le runtime ne lance que
# `node dist/main.js`, et ces outils embarquent leurs propres CVE (tar, undici,
# ip-address, brace-expansion). Même durcissement que hub/mcp.
RUN apk upgrade --no-cache && \
    rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
           /opt/yarn-v* /usr/local/bin/yarn /usr/local/bin/yarnpkg

# node:*-alpine fournit déjà un utilisateur non privilégié `node` (uid/gid
# 1000) — pas de raison de tourner root pour un process HTTP + microservice.
# Pas de `--chown` ici : le runtime ne fait que LIRE ses dépendances, et les
# réécrire empêcherait Docker de réutiliser les blobs du stage source.
COPY --from=deploy /deploy/node_modules ./node_modules
COPY --from=deploy --chown=node:node /deploy/dist ./dist
COPY --from=deploy --chown=node:node /deploy/package.json ./
COPY --from=deploy --chown=node:node /deploy/certs ./certs
USER node

EXPOSE 1340
CMD ["node", "dist/main.js"]
