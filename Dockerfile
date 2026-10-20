# syntax=docker/dockerfile:1

# Alpine, et non Debian slim : le socle représentait les deux tiers de l'image
# (337 MB pour 115 MB de node_modules et 148 KB de dist, mesuré le 2026-09-11).
# Aucune dépendance native ici — NestJS, Fastify, ioredis et rxjs sont du JS pur
# — donc rien qui dépende de la glibc.
#
# Tag + digest : le tag seul peut être re-poussé, le digest fige l'image.
# Mettre à jour après :
#   docker pull node:24.21.0-alpine && \
#   docker inspect --format '{{index .RepoDigests 0}}' node:24.21.0-alpine
# ⚠️ Le digest est répété littéralement dans chaque FROM, à dessein. Le passer
# par un `ARG` global le rendrait surchargeable (`--build-arg NODE_IMAGE=…`),
# ce qui annulerait la reproductibilité que ce pin existe pour garantir. Toutes
# les occurrences doivent rester identiques.

# ─────────────────────────────────────────────────────────────────────────────
# base — corepack + pnpm. Sert aux stages d'installation, PAS à l'image finale.
# ─────────────────────────────────────────────────────────────────────────────
FROM node:24.21.0-alpine@sha256:be80f76cf40ec8e42b9bec49f60a55e0660f30af58d3e5a25530785b30ea67e2 AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
WORKDIR /app
# Version de pnpm lue depuis `packageManager`, jamais codée en dur : un pin ici
# diverge en silence de ce qu'installe la CI — c'était le cas jusqu'au
# 2026-09-11 (image figée sur pnpm 10.30.3). Aligné sur hub/api et hub/front.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN corepack enable && \
    PNPM_VERSION=$(node -p "require('./package.json').packageManager.split('@')[1]") && \
    corepack prepare pnpm@${PNPM_VERSION} --activate

# ─────────────────────────────────────────────────────────────────────────────
# deps / build — dépendances complètes, puis compilation TypeScript.
# ─────────────────────────────────────────────────────────────────────────────
FROM base AS deps
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --ignore-scripts

FROM deps AS build
COPY tsconfig.json ./
COPY src ./src
RUN pnpm run build

# ─────────────────────────────────────────────────────────────────────────────
# prod-deps — SEULES les dépendances de production, dans un stage dédié.
# Remplace le second `pnpm install --prod` qui élaguait l'arbre de build en
# place : un stage séparé ne laisse aucune trace des paquets de dev.
# ─────────────────────────────────────────────────────────────────────────────
FROM base AS prod-deps
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --prod --frozen-lockfile --ignore-scripts

# ─────────────────────────────────────────────────────────────────────────────
# runtime — repart d'une base NUE : ni corepack, ni pnpm, ni PNPM_HOME.
# L'ancien `FROM base` embarquait tout cela dans l'image finale.
# ─────────────────────────────────────────────────────────────────────────────
FROM node:24.21.0-alpine@sha256:be80f76cf40ec8e42b9bec49f60a55e0660f30af58d3e5a25530785b30ea67e2 AS runtime
WORKDIR /app
ENV NODE_ENV=production

# Correctifs Alpine postérieurs au digest épinglé (OpenSSL 3.5.7 → 3.5.8 au
# 2026-10-19), et retrait de npm, corepack et yarn : le runtime ne lance que
# `node dist/main.js`, et ces outils embarquent leurs propres CVE (tar, undici,
# ip-address, brace-expansion). Même durcissement que hub/mcp.
RUN apk upgrade --no-cache && \
    rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
           /usr/local/lib/node_modules/corepack /usr/local/bin/corepack \
           /opt/yarn-v* /usr/local/bin/yarn /usr/local/bin/yarnpkg

# node:*-alpine fournit déjà un utilisateur non privilégié `node` (uid/gid
# 1000) — pas de raison de tourner root pour un process HTTP + microservice.
# Pas de `--chown` ici : le runtime ne fait que LIRE ses dépendances, et les
# réécrire empêcherait Docker de réutiliser les blobs du stage source.
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./
# AC publiques de Redis (lot 3d), lues via REDIS_TLS_CA_FILE=certs/redis-ca-<env>.pem.
COPY --chown=node:node certs ./certs
USER node

EXPOSE 1340
CMD ["node", "dist/main.js"]
