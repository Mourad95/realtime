---
name: deployer-realtime
description: Use when un déploiement de hub/realtime échoue ou doit être préparé ; quand le stage Package s'arrête sur le scan Trivy, sur Docker absent de l'agent, ou attend un agent ; quand un déploiement revient à l'image précédente ; quand un flux SSE arrive en tampon ou n'arrive pas côté navigateur après une mise en ligne ; quand `/health` répond mais que `redis.status` n'est pas `connected` ; avant une première mise en production de ce service, qui exige une préparation manuelle de nginx qu'aucun pipeline ne fait.
---

# Déployer hub/realtime

CI et déploiement vivent dans `azure-pipelines.yml` : lint, build `tsc`,
`vitest`, image, puis **`develop` → préprod, `main` → prod** — même convention
que LTM-HUB-API et LTM-HUB-FRONT, adoptée le 2026-08-06. Avant cette date le
canal ne visait que la préprod, et c'est `main` qui l'y déployait : un pipeline
plus ancien que cette date ne se lit pas comme celui d'aujourd'hui.

## Ce que fait le pipeline

1. **Package** : `docker build --platform linux/amd64` du `Dockerfile` racine,
   scan Trivy (HIGH/CRITICAL, `--ignore-unfixed`, bloquant), `docker save` en
   artefact `realtime-image`. Depuis le 2026-10-19, plus rien n'est buildé sur
   l'hôte : ce qui tourne est ce qui a été scanné.
2. **Déploiement** (`azure-templates/deploy-ssh-realtime.yml`, partagé par les
   deux environnements) : le garde partagé « Run périmé » (`ltm-workspace`,
   tag `garde-run-perime-v2`) passe orange un run dépassé sans rien déployer ;
   sinon dépose l'archive et
   `apps/realtime/deploy/deploy.sh` dans `/home/deploy/ltm-realtime`, puis lance
   le script.
3. **`deploy.sh`** : `docker load`, tag `ltm-hub-realtime:latest`, puis,
   **depuis `/home/LTM-HUB-API`** :
   `docker compose up -d --no-build --force-recreate --no-deps realtime`.
   C'est ce dépôt-là qui porte le `docker-compose.yml` décrivant ce service.
   Il vérifie ensuite le healthcheck Docker, **puis** que `/health` renvoie
   `redis.status = connected`. Sans ce second contrôle, un service démarré mais
   déconnecté de Redis passerait pour sain tout en étant muet. En cas d'échec,
   il revient à l'image précédente (tag `ltm-hub-realtime:rollback`) et le run
   échoue.

## La préparation manuelle de la production

Le **`location /api/events` de nginx** — sans lui le flux est mis en tampon et
le navigateur ne reçoit rien avant la fin. Configuration dans
[`nginx.md`](nginx.md), avec le `deny` de l'endpoint interne.

## Gotchas

- ⚠️ **Trivy rouge : corriger l'image, pas le seuil.** Une CVE corrigeable se
  traite par une montée de version (override pnpm en plage si une dépendance
  épingle, voir `docs/securite.md`) ou par le `apk upgrade` du runtime. Le
  stage ne bloque pas les CVE sans correctif publié (`--ignore-unfixed`).
- ⚠️ **Package en attente : le Mac du lanceur est éteint.** Seulement avec
  `agent: lanceur` (lancement manuel). Par défaut le stage prend le premier Mac
  du pool qui a la capability `docker` (ADR-0028, amendement du 2026-12-12) ;
  Docker Desktop arrêté, l'étape « Docker disponible » le lance. Si elle échoue
  sur un Mac, relancer avec `agent: lanceur`.
- ⚠️ **`--no-build` n'est pas décoratif.** Le compose de LTM-HUB-API garde un
  `build:` vers le clone `/home/realtime`, que plus rien ne met à jour : un
  `--build` reconstruirait une version périmée.
- ⚠️ **`--no-deps` n'est pas une optimisation.** Sans lui, `redis` est recréé, et
  l'API abandonne ioredis après 10 essais — incident du 25/07.
- ⚠️ **Un healthcheck vert ne prouve pas que le canal fonctionne.** C'est
  précisément pourquoi `deploy.sh` lit `redis.status` en second.

## Ce qui n'est pas ici

**Deux** invariants restent dans `CLAUDE.md`, parce que les ignorer casse la
production même sans déployer soi-même : l'**ordre `realtime → api → front`** et
le fait que ce service **ne génère pas de `.env`**. Ce sont des faits sur le
système, pas des étapes d'une procédure.

`--no-deps` et `--no-build` n'en sont pas, malgré les apparences : ils n'ont de
sens qu'attachés à la commande `docker compose` qu'ils modifient. Ils restent
donc dans cette skill, en Gotchas, et **nulle part ailleurs**.
