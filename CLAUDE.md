# Conventions agents — hub/realtime

Conventions **locales** à ce service, lues par Claude Code et, via `AGENTS.md`,
par Codex. Tout ce qu'elles citent est **dans ce dépôt** ou dans `hub/api`.
Préférences personnelles : `CLAUDE.local.md` (non versionné).

## Rôle

Service NestJS (adapter **Fastify**, pas Express) qui consomme les canaux Redis
pub/sub publiés par `hub/api` (Sails) et expose `GET /api/events`, le flux SSE
qui remplace l'ancien canal socket.io. C'est la première brique NestJS de la
migration de `hub/api` hors de Sails — socle du futur backend, pas un
prototype. Plan de la migration du canal : `hub/api`,
`docs/specs/2026-08-03-sse-channel-migration.md`.

## Toolchain

- **Node ≥ 24.13.1**, **pnpm@12.3.4** (`packageManager` + `engines` fixés dans
  `package.json`). Jamais `npm install`.
- **TypeScript 7** (compilateur natif), **Vitest** (pas Jest), **oxlint** (pas
  ESLint : typescript-eslint ne supporte pas TypeScript 7).

```bash
pnpm install
pnpm run lint            # oxlint type-aware — seuils, promesses, types des specs compris
pnpm build               # tsc -> dist/
pnpm test                # build puis vitest run
pnpm run test:coverage   # avec seuils de couverture (ce que lance la CI)
pnpm run test:tooling    # tests des hooks
pnpm start               # node dist/main.js
```

## Garde-fous : l'outil tranche, pas la prose

- **oxlint** (`.oxlintrc.json`, en `error`) : fichier ≤ 400 lignes de code,
  fonction ≤ 50, complexité ≤ 10, imbrication ≤ 4, paramètres ≤ 4 ; `any`
  interdit ; promesse non attendue ou passée là où un callback synchrone est
  attendu interdite. `--type-check` vérifie aussi les **specs**, que `tsc`
  ignore (tsconfig n'inclut que `src/` hors specs) et que Vitest ne type pas.
- ⚠️ **Jamais `import type` pour une dépendance injectée.** NestJS lit le type
  des paramètres de constructeur à l'exécution (`emitDecoratorMetadata`) ; un
  `import type` l'efface et l'injection échoue au démarrage, sans erreur de
  compilation. C'est pourquoi `consistent-type-imports` n'est pas activée.
- Couverture ≥ 80 % (`vitest.config.mts`), et 80 % visés sur les lignes
  modifiées d'une PR (`azurepipelines-coverage.yml`).
- Le hook `.claude/hooks/post-edit.mjs` rejoue oxlint sur chaque fichier
  modifié par l'agent ; la CI rejoue tout.

## Méthode de travail

- **Diff descriptible en une phrase** → le faire directement.
- **Plusieurs fichiers ou approche incertaine** → plan mode (`Shift+Tab`).
- **Chantier sur plusieurs PR** → spec autonome dans
  `docs/specs/AAAA-MM-JJ-<sujet>.md`, exécutée dans une nouvelle session.
- **Avant de rendre** → `/code-review` sur le diff.

## Architecture

- Application **hybride** : HTTP (Fastify) + microservice `Transport.REDIS`
  (`app.connectMicroservice` + `startAllMicroservices`), pattern officiel NestJS.
  `buildApp({ connectRedis })` (`src/main.ts`) rend ce choix **explicite** :
  - `connectRedis: true` (défaut, utilisé par `bootstrap()` en production) —
    le microservice Redis DOIT démarrer. Si `REDIS_HOST` n'est pas positionné,
    `buildApp()` **jette une erreur explicite** plutôt que de démarrer
    silencieusement sans rien consommer (un service qui répond 200 sur
    `/health` sans écouter aucun canal serait indétectable en prod).
  - `connectRedis: false` — réservé aux tests ; les deux régimes et leurs
    pièges sont dans la rule `tests-socket-reelle`.
- `forceCloseConnections: true` **et** `app.enableShutdownHooks()` sont **tous
  les deux obligatoires** — deux moitiés du même mécanisme.
  `enableShutdownHooks()` (désactivé par défaut par NestJS) déclenche
  `app.close()` sur SIGTERM ; `forceCloseConnections` empêche cette fermeture
  d'attendre indéfiniment un flux SSE ouvert. Sans le premier, un SIGTERM en
  conteneur (PID 1, aucune disposition de signal par défaut) laisse le process
  bloqué jusqu'au SIGKILL de fin de grâce — le second n'étant jamais appelé.
  - ⚠️ **Poser `forceCloseConnections` sur le constructeur `FastifyAdapter`**
    (`new FastifyAdapter({ forceCloseConnections: true })`), **jamais** sur le
    3ᵉ argument de `NestFactory.create()` — alors même que la **documentation
    officielle de NestJS** (`faq/keep-alive-connections`) montre l'inverse.
    C'est une option **Fastify**.
  - Chaîne vérifiée dans les paquets installés (NestJS 11.1.28, Fastify 5.10.0,
    le 2026-08-07) : `NestApplication.close()` → `httpAdapter.close()` →
    `FastifyAdapter.close()` → `this.instance.close()` → `fastify.close()`,
    **qui lit l'option**. Seul le spread du constructeur l'y amène
    (`fastify({...instanceOrOptions})`, `fastify-adapter.js`). Dans `@nestjs/*`
    le nom n'existe que dans un fichier de typage
    (`nest-application-options.interface.d.ts`), jamais dans du code exécutable.
  - ⚠️ **Posé au mauvais endroit, c'est du code mort qui ne lève ni n'avertit.**
    Découvert en réparant `src/shutdown.spec.ts` (revue I3) : le test passait
    déjà AVANT la correction, Fastify retombant sur son défaut interne
    `'idle'` — qui ferme toutes les connexions en l'absence de `serverFactory`,
    masquant que la ligne déclarée n'avait jamais eu d'effet.
  - Verrouillé par `src/shutdown.spec.ts` : un vrai flux `/api/events` reste
    ouvert (cookie JWT valide, jamais consommé) au moment du SIGTERM, si bien
    que retirer l'option — ou la reposer au mauvais endroit — fait échouer le
    test par timeout (`app.close()` ne se résout plus : > 3000 ms mesuré,
    contre 0-4 ms avec). Pas seulement la présence de la ligne. Vérifié en
    conteneur Docker réel : `docker stop` < 200 ms au lieu des 10 s de grâce.
  - ⚠️ Une version antérieure affirmait que « seul `ExpressAdapter` le
    consomme » : faux, et invérifiable ici — `@nestjs/platform-express` n'est
    pas installé, le grep censé le prouver portait sur un répertoire
    inexistant. **Un vide de recherche n'est pas une preuve.**
- Le conteneur tourne en utilisateur non privilégié `node` (uid 1000, fourni
  par l'image `node:24-slim`) — voir `Dockerfile`, stage `runtime`.
- `SnapshotClient` (`src/snapshot/snapshot.client.ts`) va chercher, à
  l'ouverture d'un flux SSE, l'état courant des conversions actives d'un
  utilisateur auprès de `GET /api/internal/events-snapshot` (`hub/api`).
  `fetch(userId)` **ne rejette jamais** — timeout, réseau, HTTP non-2xx, JSON
  illisible ou corps de forme inattendue retournent tous `{conversions: []}`
  (mode dégradé délibéré : `EventsController` fusionne ce flux avec le flux
  live Redis par un `merge` RxJS, où une source qui erre termine le flux
  entier — protégé en plus par un `catchError` propre au contrôleur, la
  promesse de ce client n'est pas une dépendance silencieuse). Timeout fixe à
  2s (`SNAPSHOT_TIMEOUT_MS`) via `AbortController`, car ce fetch est sur le
  chemin d'ouverture de chaque connexion SSE. N'envoie **jamais**
  `x-forwarded-for` — côté `hub/api`, c'est l'absence de cet en-tête qui
  neutralise le limiteur par IP (120 req/min/IP) pour distinguer le trafic
  interne du trafic nginx ; l'ajouter ferait tomber toute reconnexion de
  masse dans ce seau partagé au lieu du seau dédié 20 req/min/userId.
- `EventsController` (`src/events/events.controller.ts`, `GET /api/events`) :
  `merge(live$, snapshot$, heartbeat$)` — **jamais `concat`**, qui attendrait
  la résolution du snapshot avant de souscrire au live et perdrait tout
  événement publié pendant l'appel HTTP. `retry` (15s,
  `SSE_RETRY_MS`) est posé sur CHAQUE événement du flux (pas seulement le
  premier — `merge` ne garantit aucun ordre entre les trois sources) : sans
  lui, `EventSource` reconnecte au défaut du navigateur (~3s), ce qui
  atteint exactement la borne 20 req/min/userId du rate-limit de
  `/api/internal/events-snapshot` et fait perdre le snapshot au client
  précisément en se reconnectant. `userId` se résout depuis le cookie JWT
  (`resolveUserId`, nom de cookie `COOKIE_NAME`="token" par défaut, aligné
  sur `hub/api`, `config/env.js` § `config.cookie.name` ; secret
  `JWT_SECRET`, **celui de hub/api**, jamais api-legacy ni webapp-v2) ; un
  cookie absent ou invalide lève `UnauthorizedException` (statut ≠ 200 ⇒
  `EventSource` ferme le flux définitivement, par design, plutôt que de
  boucler sur un cookie mort). `stream(@Req())` ne fait que résoudre le
  `userId` puis déléguer à `buildStream(userId)`, gardée testable sans
  requête HTTP réelle. `buildApp()` (`src/main.ts`) refuse de démarrer sans
  `JWT_SECRET` (même raisonnement que `REDIS_HOST` : un service qui répond
  200 sur `/health` tout en renvoyant 401 sur CHAQUE connexion à
  `/api/events`, sans aucun log distinguant ce cas d'un cookie légitimement
  absent, serait indétectable en prod). `heartbeat$` émet `{type:'ping',
  data:'ping'}` — **jamais `data: ''`** : la spec HTML n'envoie l'événement
  au script client que si le buffer de données est non vide au moment de la
  ligne blanche (`SseStream._transform`, `@nestjs/core`) ; un payload vide
  fait toujours transiter des octets (suffisant pour tenir nginx) mais ne
  déclenche jamais `addEventListener('ping', ...)` côté navigateur.
- En-têtes `Cache-Control: no-cache, no-store` et `X-Accel-Buffering: no` sur
  `/api/events` : NestJS les pose déjà sans configuration sur toute réponse
  `@Sse()` réussie (`SseStream.commitHeaders()` écrit sur la réponse Node
  brute, court-circuitant le pipeline Fastify, hook `onSend` inclus). Le hook
  explicite `registerSseHeaders` (`src/main.ts`) reste nécessaire pour la
  **réponse d'échec d'authentification**, un corps JSON qui passe, lui, par le
  pipeline normal. Ceinture et bretelles — pas une dépendance silencieuse à la
  configuration nginx du projet, connue pour diverger du dépôt.
- **`RedisHealthService`** (`src/redis/redis-health.service.ts`, revue finale
  de branche C2) : alimenté par `microservice.status` (ServerRedis, main.ts —
  PAS un client ioredis dédié, pour refléter le VRAI transport). `/health`
  répond **503** (`{status:'degraded', redis:{status,healthy:false}, ...}`)
  dès que ce statut quitte `'connected'` — 'unknown' (mode
  `connectRedis:false`, avant le premier statut réel) compte comme sain,
  seul un statut RÉELLEMENT observé `'disconnected'`/`'reconnecting'`
  dégrade. `EventsController.buildStream()` complète (`takeUntil`) chaque
  flux SSE actif sur la même transition — pas une erreur : une complétion
  d'Observable `@Sse()` termine la réponse HTTP normalement (200 déjà
  envoyé), donc `EventSource` la traite comme un arrêt mi-flux et reconnecte
  seul via le `retry:` déjà reçu, PAS comme un échec de handshake (spec HTML
  — voir C1 côté hub/front). Chaque reconnexion relance un `snapshot$` frais,
  indépendant de Redis. `retryAttempts`/`retryDelay` (main.ts,
  `connectMicroservice`) sont **obligatoires** : sans eux, `ServerRedis`
  (`createRetryStrategy()`, server-redis.js) abandonne toute reconnexion dès
  la première coupure — un incident Redis transitoire deviendrait permanent.
  Testé par simulation de coupure APRÈS démarrage (double ioredis en mémoire,
  `src/redis-connection-loss.spec.ts`), pas seulement au démarrage
  (`REDIS_HOST` absent, déjà couvert par `main.spec.ts`).

## Configuration

Les huit variables sont documentées **dans `.env.example`**, une par une avec
leur rôle et leur défaut — jamais de secret en dur ni en ligne de commande.
Les redécrire ici en ferait une seconde source, qui divergerait.

Deux gardes valent d'être connues avant d'ouvrir ce fichier :

- `buildApp()` **refuse de démarrer** sans `REDIS_HOST` ni `JWT_SECRET`. Un
  service qui répond 200 sur `/health` sans écouter aucun canal — ou en
  renvoyant 401 sur chaque connexion — serait indétectable en production.
- ⚠️ `JWT_SECRET` est celui de **`hub/api`**. Les trois backends Sails
  (`hub/api`, `api-legacy`, `webapp-v2`) ont des secrets **différents** :
  ne jamais supposer qu'ils sont interchangeables.

## Dette connue

- **`Dockerfile` non buildé en CI.** Depuis le 2026-08-05, `azure-pipelines.yml`
  le construit **au déploiement**, sur l'hôte : un Dockerfile cassé fait échouer
  le déploiement, pas la CI. Risque borné — `docker compose up -d --build`
  s'arrête avant de recréer quoi que ce soit, donc le conteneur en place
  continue de servir. Arbitrage volontaire, à revoir si le Dockerfile bouge
  souvent.

## Déploiement

La procédure vit dans la skill `deployer-realtime` (pipeline, préparations
manuelles de la production, `dubious ownership`, vérifications d'après
recréation). Deux faits restent ici : ils cassent la production même sans
déployer soi-même.

⚠️ **Ordre obligatoire : `realtime` → `api` → `front`.** `hub/api` et
`hub/front` ont retiré socket.io de leur code ; les déployer avant que ce
service ne soit en ligne couperait toute progression temps réel.

⚠️ **Ce service ne génère pas de `.env`.** Le bloc `environment:` du service
`realtime` (compose de LTM-HUB-API) interpole ses variables depuis le `.env`
de LTM-HUB-API, ce qui garantit **par construction** que `JWT_SECRET` et
`INTERNAL_SNAPSHOT_SECRET` sont identiques des deux côtés. Ne jamais recopier
ces valeurs ici — une copie finirait par diverger. Le conteneur ne reçoit que
les variables listées dans ce bloc : une variable nouvelle s'y ajoute, sinon
elle reste absente.

## Où vit le reste

Rien n'a été supprimé : ce qui est sorti d'ici se charge automatiquement au bon
moment, ce qu'un paragraphe ne sait pas faire. Déployer et ses pièges → skill
`deployer-realtime` (à l'invocation). Les deux régimes de test, `connectRedis`,
`Module._load` → rule `tests-socket-reelle` (en ouvrant un test ou une fixture).
Citer du code, ici et vers un autre dépôt → rule `citation-inter-depots` (en
ouvrant un `.md` ou un `.ts`). Livrer une branche → skill `ship-branch`.

## Coût des sous-agents et du contexte

Mesuré le 2026-09-22 sur une session à 214 $ : sous-agents `general-purpose` en
Opus effort high pour de la simple extraction, fil principal monté à 488k sans
compaction. `.claude/settings.json` fixe le modèle des sous-agents à Sonnet
(`CLAUDE_CODE_SUBAGENT_MODEL`) et déclenche la compaction à 20 % de la fenêtre
(`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`, ~200k sur le 1M).

- Lecture, recherche, extraction → `Explore` (lit des extraits), pas
  `general-purpose` (charge les fichiers entiers). `model: "opus"` seulement pour
  un raisonnement que Sonnet ne tient pas.
- Un sous-agent par morceau **indépendant** ; en dessous de 10 fichiers, lire
  soi-même.
- Au-delà d'environ 150k de contexte : `/compact` en cours de tâche, `/clear` au
  changement de sujet.

## Git

- **`develop` = préprod, `main` = prod** ; le merge est le déploiement. Ni
  commit ni push direct : refusés par `.githooks/` (armés par `pnpm install`)
  et par la branch policy Azure.
- **Le merge dans `develop` n'appartient pas à la session** : elle pousse sa
  branche et ouvre la PR ; l'équipe merge.
- **Une branche par chantier**, `type/sujet-en-kebab-case` ; **commit**
  `type(scope): sujet`, refusé sinon par `.githooks/commit-msg`.
- **Correctif de production** : `hotfix/*` depuis `main`, mergé dans `main` et
  `develop`.
- PR : `az repos pr create --org https://dev.azure.com/aumarmourad --project
  LTM-HUB --repository realtime --source-branch <branche> --target-branch
  develop` si `az` est installé ; sinon
  `https://dev.azure.com/aumarmourad/LTM-HUB/_git/realtime/pullrequestcreate?sourceRef=<branche>&targetRef=develop`.

- Sécurité : état et points ouverts dans `docs/securite.md`.
