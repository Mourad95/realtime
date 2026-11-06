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
   ne répond pas ou répond autre chose que 200 ou 401 (un 403 du HUB est celui
   d'un intermédiaire, jamais de `hub/api` : il compte comme indisponible). Ce service ne vérifie aucun jeton et ne reçoit pas `JWT_SECRET` ;
4. plafond mensuel atteint → `503 assistant_paused` ;
5. forfait mensuel épuisé → `402 quota_exceeded` avec la jauge ;
6. garde d'abus (30/heure, 100/jour) → `429 rate_limited` avec `reason` et `resetsAt` ;
7. appel au modèle (`apps/assistant/src/anthropic.ts`, `fetch` sans SDK,
   échéance 20 s), jugement de la réponse contre le catalogue
   (`apps/assistant/src/judge.ts`), journal, dépense. Seule une réponse
   porteuse de `commands` compte au forfait, dédupliquée par `requestId` ;
   la réponse 200 porte la jauge `quota`.

`GET /api/assistant/quota` rend la jauge du bouton Forfait
(`{plan, limit, used, renewsAt}`).

Forfait (`apps/assistant/src/store.ts`, `MONTHLY`) : 10 gratuit, 100 Solo,
500 Galaxy, 2000 Universe. La période se cale sur la recharge des crédits de
transcription : le HUB rend `renewsAt` dans l'identité (même calcul que le
plugin desktop, `nextCreditsResetAt`). Quand le HUB recharge, la date change,
la clé du compteur aussi : aucun cron ici. Sans recharge (gratuit, essai,
pause), la période finit le 1er du mois suivant, UTC. Un changement de plan
qui déplace la date de recharge remet le compteur à zéro.

La place se **réserve avant** l'appel au modèle (filtre `count < limite` et
incrément dans un même `findOneAndUpdate`) : deux onglets ne dépassent pas la
limite. Elle se rend quand la réponse ne modifie rien (question, refus, échec,
débit dépassé). Le nouvel essai d'une demande comptée (même `requestId`, même
texte) ne prend pas de place ; il se prend une seule fois.

Contrepartie voulue : la place reste prise pendant l'appel au modèle. À une
place de la limite, une demande lancée pendant qu'une autre attend sa réponse
reçoit 402, même si la première finit par rendre sa place (question, refus).
Le dépassement du forfait, lui, n'arrive plus.

## Données

Base propre (`ASSISTANT_DB`), jamais celle du HUB (`apps/assistant/src/store.ts`) :
`assistant_quota` (compteur par période, TTL fin + 30 jours ; dédup `requestId` 24 h), `assistant_budget` (un document par mois),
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

Image propre (`apps/assistant/Dockerfile`, construite depuis la racine), pipeline
propre (`apps/assistant/azure-pipelines.yml`), scan Trivy, puis chargement tel quel
sur l'hôte par `apps/assistant/deploy/deploy.sh` : rien n'y est buildé. `develop`
déploie en préprod, `main` en prod derrière approbation.

Conteneur `ltm-assistant`, port 1341 lié à la boucle locale, dossier
`/home/deploy/ltm-assistant`. Pas de réseau partagé avec le HUB : `HUB_API_URL` est
son URL publique. Le `.env` est généré par
`apps/assistant/azure-templates/deploy-ssh-assistant.yml`, qui échoue en nommant une
variable absente ou contenant `'`. Les valeurs y sont écrites entre guillemets simples
(`env_file` de Compose interpole `$` et coupe à ` #`), et le dossier est créé en 700
avant le dépôt ; groupes Library `ltm-assistant-preprod` et `ltm-assistant-prod`.

Contrôle de démarrage (`deploy.sh`) : `/health` en 200, puis
`/api/assistant/quota` en 401 avec un cookie factice, ce qui prouve que le HUB a été
joint (les deux sondes se répètent jusqu'à `SMOKE_TIMEOUT`, 60 s). Sinon, retour à
l'image précédente. Après succès, la même route est sondée par `HUB_API_URL` (la route
publique) : une autre réponse que 401 émet un avertissement Azure
(`##vso[task.logissue type=warning]`) qui renvoie au bloc nginx du runbook, sans faire
échouer ni annuler le déploiement. Sans cookie, `identity.ts` rend
`anonymous` sans interroger le HUB : le cookie fait partie de la sonde.

Hors dépôt : la route nginx `location ^~ /api/assistant/` vers `127.0.0.1:1341` se
pose à la main sur chaque hôte, sinon `/api/assistant/*` part vers `hub/api` et rend
404. Runbook du wiki : `06-runbooks/deployer-assistant.md`.
