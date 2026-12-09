# syntax=docker/dockerfile:1

# Image de `apps/assistant`, construite depuis la RACINE du workspace (le
# lockfile y vit) : `docker build -f apps/assistant/Dockerfile .`. Construite et
# scannée en CI, puis chargée sur l'hôte : rien n'est buildé en production.
#
# Même socle que le Dockerfile de realtime (Alpine, tag exact sans digest, tag
# répété dans chaque FROM) : voir les raisons en tête de `Dockerfile`. Le tag
# figure dans trois Dockerfile (`Dockerfile`, `apps/reporting/Dockerfile` et
# celui-ci) : ils se mettent à jour ensemble.
FROM node:26.13.0-alpine AS base
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# pnpm : binaire autonome copié de l'image officielle (https://pnpm.io/docker). Node
# 25+ n'embarque plus Corepack (nodejs/node#57617). L'étiquette doit suivre
# `packageManager` : le test échoue le build sinon (lancé hors du projet, pour que
# pnpm ne bascule pas de lui-même vers la version de `packageManager`).
COPY --from=ghcr.io/pnpm/pnpm:12.28.0-alpine@sha256:ceebfda2c66b380934ae83c2be6a20a9e04df1cace9da4005178d65f60ddb36e /opt/pnpm /opt/pnpm
RUN for bin in pnpm pn pnpx pnx; do ln -s "/opt/pnpm/$bin" "/usr/local/bin/$bin"; done && \
    ATTENDU=$(node -p "require('./package.json').packageManager.split('@')[1]") && \
    OBTENU=$(cd / && pnpm -v) && \
    { [ "$OBTENU" = "$ATTENDU" ] || { echo "pnpm $OBTENU dans l'image, $ATTENDU attendu (packageManager)"; exit 1; }; }

FROM base AS build
COPY apps/assistant/package.json ./apps/assistant/
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --ignore-scripts --filter @ltm/assistant
COPY apps/assistant/tsconfig.json ./apps/assistant/
COPY apps/assistant/src ./apps/assistant/src
RUN pnpm --filter @ltm/assistant run build

# L'app autonome : `dist`, package.json et ses seules dépendances de production.
FROM build AS deploy
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm --filter @ltm/assistant --prod deploy --ignore-scripts /deploy

FROM node:26.13.0-alpine AS runtime
WORKDIR /app
ARG BUILD_SHA=""
ENV NODE_ENV=production \
    BUILD_SHA=${BUILD_SHA}
# Même durcissement que le runtime de realtime (voir `Dockerfile`), exigé par
# le scan Trivy du pipeline.
RUN apk upgrade --no-cache && \
    rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
           /opt/yarn-v* /usr/local/bin/yarn /usr/local/bin/yarnpkg
COPY --from=deploy /deploy/node_modules ./node_modules
COPY --from=deploy --chown=node:node /deploy/dist ./dist
COPY --from=deploy --chown=node:node /deploy/package.json ./
USER node
EXPOSE 1341
# Sans HEALTHCHECK Docker : `deploy/deploy.sh` sonde /health et le HUB lui-même.
# Le service s'arrête (code 1) si sa configuration ou Mongo manque au démarrage.
CMD ["node", "dist/main.js"]

# Traçabilité du commit : en dernier, pour que le SHA (qui change à chaque commit)
# n'invalide aucune couche en amont. Passé par `--build-arg` du build CI.
ARG GIT_SHA=""
LABEL org.opencontainers.image.revision="$GIT_SHA"
