# Conventions agents — `apps/assistant`

Service des assistants LLM du HUB (ADR-0045 du wiki,
`07-decisions/0045-assistant-musical-transversal.md`, encore sur la branche
`docs/assistant-musical-transversal` au 2026-11-05). Conventions **propres à cette app** ;
toolchain, garde-fous, méthode et git : `CLAUDE.md` de la racine. Chemins cités
depuis la racine du dépôt.

## Rôle

Première capacité : `score.edit`, l'assistant Chopy de l'éditeur de partition
(spec du front `hub/front`, `docs/specs/2026-11-05-assistant-chopy-llm.md`).
Une demande en langue naturelle devient une liste de commandes du catalogue de
l'éditeur ; le front les applique. Ce service ne lit ni n'écrit jamais une
partition.

`POST /api/assistant/score-edit` (`apps/assistant/src/assistant.controller.ts`),
dans cet ordre (`apps/assistant/src/service.ts`) :

1. corps validé par zod (`bodySchema`), sinon `400 invalid_body` ;
2. `catalogVersion` connue (`apps/assistant/src/catalog/catalogs/`), sinon `409 catalog_outdated` ;
3. identité demandée au HUB, cookie relayé tel quel
   (`GET /api/v1/assistant/identity`, `apps/assistant/src/identity.ts`) :
   `401` anonyme, `403 support_session`, `503 assistant_unavailable` si le HUB
   ne répond pas. Ce service ne vérifie aucun jeton et ne reçoit pas `JWT_SECRET` ;
4. plafond mensuel atteint → `503 assistant_paused` ;
5. quota (20/jour gratuit, 200/jour payant, 30/heure) → `429 quota_exceeded` ;
6. appel au modèle (`apps/assistant/src/anthropic.ts`, `fetch` sans SDK,
   échéance 20 s), jugement de la réponse contre le catalogue
   (`apps/assistant/src/judge.ts`), journal, dépense.

## Données

Base propre (`ASSISTANT_DB`), jamais celle du HUB (`apps/assistant/src/store.ts`) :
`assistant_quota` (TTL), `assistant_budget` (un document par mois),
`assistant_journal` (TTL 30 jours). L'alerte à 80 % du plafond part une fois
par mois sur le webhook des erreurs.

## Catalogue

`apps/assistant/src/catalog/catalogs/<version>.json` est **exporté** du front
(`src/containers/score-editor/model/commands/__export__/`) : jamais édité ici.
Une nouvelle version du catalogue s'ajoute à côté de l'ancienne, pour que les
onglets ouverts sur l'ancienne version reçoivent encore une réponse. Le rendu
du contexte (`apps/assistant/src/context/context.ts`) est figé des deux côtés
par le même fichier d'or.

## Configuration

`apps/assistant/src/config.ts` : `MONGO_URI`, `ASSISTANT_DB`, `HUB_API_URL`
(inclut déjà `/api`), `ANTHROPIC_API_KEY`, `ASSISTANT_MONTHLY_BUDGET_USD`,
`SLACK_WEBHOOK_URL_ERROR`, `ENV_TAG`, `PORT` (1341 par défaut). Le modèle est
une constante (`MODEL`), retenu au banc : en changer repasse par le banc et
`PRICES`.

## Déploiement

Pas encore d'image ni de pipeline : Dockerfile, pipeline, route nginx
`/api/assistant/` et variables de déploiement font un lot à part.
