# syntax=docker/dockerfile:1

# Image de `apps/reporting`, construite depuis la RACINE du workspace (le
# lockfile y vit) : `docker build -f apps/reporting/Dockerfile .`. Construite et
# scannée en CI, puis chargée sur l'hôte : rien n'est buildé en production.
#
# Même socle que le Dockerfile de realtime (Alpine, tag exact sans digest, tag
# répété dans chaque FROM) : voir les raisons en tête de `Dockerfile`. Les deux
# se mettent à jour ensemble.
FROM node:26.13.0-alpine AS base
WORKDIR /app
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

FROM base AS build
COPY apps/reporting/package.json ./apps/reporting/
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --ignore-scripts --filter @ltm/reporting
COPY apps/reporting/tsconfig.json ./apps/reporting/
COPY apps/reporting/src ./apps/reporting/src
RUN pnpm --filter @ltm/reporting run build

# L'app autonome : `dist`, package.json et ses seules dépendances de production.
FROM build AS deploy
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm --filter @ltm/reporting --prod deploy --ignore-scripts /deploy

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
# Pas de port : le service n'a pas de serveur HTTP. Il s'arrête (code 1) si sa
# configuration ou Mongo manque au démarrage. En marche, le fil touche un fichier
# de battement à chaque passage (`src/heartbeat.ts`) ; le HEALTHCHECK vérifie son
# âge (`dist/healthcheck.js`, sortie 1 s'il dépasse 5 min ou s'il manque). Le
# fichier est sous /tmp, que le compose monte en tmpfs (`read_only`).
# Le fil bat au démarrage, après chaque fait traité et toutes les minutes pendant une attente
# (Retry-After de Slack compris) ; start_period couvre le démarrage Nest.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD ["node", "dist/healthcheck.js"]
CMD ["node", "dist/main.js"]

# Traçabilité du commit : en dernier, pour que le SHA (qui change à chaque commit)
# n'invalide aucune couche en amont. Passé par `--build-arg` du build CI.
ARG GIT_SHA=unknown
LABEL org.opencontainers.image.revision=$GIT_SHA
