# Conventions agents — `apps/realtime`

Canal temps réel du workspace. Conventions **propres à cette app** ; toolchain,
garde-fous, méthode et git : `CLAUDE.md` de la racine. Chemins cités depuis la
racine du dépôt.

## Rôle

Service NestJS (adapter **Fastify**, pas Express) qui consomme les canaux Redis
pub/sub publiés par `hub/api` (Sails) et expose `GET /api/events`, le flux SSE
qui remplace l'ancien canal socket.io. C'est la première brique NestJS de la
migration de `hub/api` hors de Sails — socle du futur backend, pas un
prototype. Plan de la migration du canal : `hub/api`,
`docs/specs/2026-08-03-sse-channel-migration.md`.

## Architecture

- Application **hybride** : HTTP (Fastify) + microservice `Transport.REDIS`
  (`app.connectMicroservice` + `startAllMicroservices`), pattern officiel NestJS.
  `buildApp({ connectRedis })` (`apps/realtime/src/main.ts`) rend ce choix **explicite** :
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
    Un test qui ne vérifie que la présence de l'option passe quand même :
    Fastify retombe sur son défaut interne
    `'idle'` — qui ferme toutes les connexions en l'absence de `serverFactory`,
    masquant que la ligne déclarée n'avait jamais eu d'effet.
  - Verrouillé par `apps/realtime/src/shutdown.spec.ts` : un vrai flux `/api/events` reste
    ouvert (cookie JWT valide, jamais consommé) au moment du SIGTERM, si bien
    que retirer l'option — ou la reposer au mauvais endroit — fait échouer le
    test par timeout (`app.close()` ne se résout plus : > 3000 ms mesuré,
    contre 0-4 ms avec). Pas seulement la présence de la ligne. Vérifié en
    conteneur Docker réel : `docker stop` < 200 ms au lieu des 10 s de grâce.
- Le conteneur tourne en utilisateur non privilégié `node` (uid 1000, fourni
  par l'image `node:*-alpine`) — voir `Dockerfile` (racine), stage `runtime`.
- `SnapshotClient` (`apps/realtime/src/snapshot/snapshot.client.ts`) va chercher, à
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
- `EventsController` (`apps/realtime/src/events/events.controller.ts`, `GET /api/events`) :
  `merge(live$, snapshot$, heartbeat$)` — **jamais `concat`**, qui attendrait
  la résolution du snapshot avant de souscrire au live et perdrait tout
  événement publié pendant l'appel HTTP. `retry` (15s,
  `SSE_RETRY_MS`) est posé sur CHAQUE événement du flux (pas seulement le
  premier — `merge` ne garantit aucun ordre entre les trois sources) : sans
  lui, `EventSource` reconnecte au défaut du navigateur (~3s), ce qui
  atteint exactement la borne 20 req/min/userId du rate-limit de
  `/api/internal/events-snapshot` et fait perdre le snapshot au client
  précisément en se reconnectant. `userId` se résout depuis le cookie JWT
  (`verifySessionCookie`, `src/session/session-cookie.ts` ; nom de cookie
  `COOKIE_NAME`="token" par défaut, aligné
  sur `hub/api`, `config/env.js` § `config.cookie.name` ; secret
  `JWT_SECRET`, **celui de hub/api**, jamais api-legacy ni webapp-v2) ; un
  cookie absent ou invalide lève `UnauthorizedException` (statut ≠ 200 ⇒
  `EventSource` ferme le flux ; `hub/front` ne le rouvre que si sa sonde
  `/users/me` répond). Avant le handler, `WebSessionGuard`
  (`src/session/web-session.guard.ts`) juge la session web comme `hub/api`
  (wiki ADR-0047) : 401 si expirée ou révoquée, 503 si les marqueurs Redis
  sont illisibles. Ses règles vivent dans `src/session/web-session.ts`, pures ;
  un jeton d'audience `pianogo-mobile` est refusé dès `verifySessionCookie`.
  `SessionRecheckInterceptor` (`src/session/session-recheck.interceptor.ts`)
  rejuge toutes les 60 s la session retenue par le guard
  (`src/session/request-session.ts`) et termine le flux qu'elle ne couvre
  plus. Le lecteur Redis (`marker-reader.ts`) charge `ioredis` par `require` pour
  rester sous le double de test. `stream(@Req())` ne fait que résoudre le
  `userId` puis déléguer à `buildStream(userId)`, gardée testable sans
  requête HTTP réelle. `buildApp()` (`apps/realtime/src/main.ts`) refuse de démarrer sans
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
  explicite `registerSseHeaders` (`apps/realtime/src/main.ts`) reste nécessaire pour la
  **réponse d'échec d'authentification**, un corps JSON qui passe, lui, par le
  pipeline normal. Ceinture et bretelles — pas une dépendance silencieuse à la
  configuration nginx du projet, connue pour diverger du dépôt.
- **`RedisHealthService`** (`apps/realtime/src/redis/redis-health.service.ts`) :
  alimenté par `microservice.status` (ServerRedis, main.ts —
  PAS un client ioredis dédié, pour refléter le VRAI transport). `/health`
  répond **503** (`{status:'degraded', redis:{status,healthy:false}, ...}`)
  dès que ce statut quitte `'connected'` — 'unknown' (mode
  `connectRedis:false`, avant le premier statut réel) compte comme sain,
  seul un statut RÉELLEMENT observé `'disconnected'`/`'reconnecting'`
  dégrade. `EventsController.buildStream()` complète (`takeUntil`) chaque
  flux SSE actif sur la même transition — pas une erreur : une complétion
  d'Observable `@Sse()` termine la réponse HTTP normalement (200 déjà
  envoyé), donc `EventSource` la traite comme un arrêt mi-flux et reconnecte
  seul via le `retry:` déjà reçu, PAS comme un échec de handshake (spec HTML). Chaque reconnexion relance un `snapshot$` frais,
  indépendant de Redis. `retryAttempts`/`retryDelay` (main.ts,
  `connectMicroservice`) sont **obligatoires** : sans eux, `ServerRedis`
  (`createRetryStrategy()`, server-redis.js) abandonne toute reconnexion dès
  la première coupure — un incident Redis transitoire deviendrait permanent.
  Testé par simulation de coupure APRÈS démarrage (double ioredis en mémoire,
  `apps/realtime/src/redis-connection-loss.spec.ts`), pas seulement au démarrage
  (`REDIS_HOST` absent, déjà couvert par `main.spec.ts`).

## Configuration

Les variables sont documentées **dans `apps/realtime/.env.example`**, une par une avec
leur rôle et leur défaut — jamais de secret en dur ni en ligne de commande.
Les redécrire ici en ferait une seconde source, qui divergerait.

Deux gardes valent d'être connues avant d'ouvrir ce fichier :

- `buildApp()` **refuse de démarrer** sans `REDIS_HOST` ni `JWT_SECRET`. Un
  service qui répond 200 sur `/health` sans écouter aucun canal — ou en
  renvoyant 401 sur chaque connexion — serait indétectable en production.
- ⚠️ `JWT_SECRET` est celui de **`hub/api`**. En prod, `api-legacy` partage ce
  même secret (le relais Unity en dépend : `hub/api/services/identity/resolveLegacyRelayUser.js:14-17`),
  mais c'est une coïncidence de configuration, pas un contrat : non vérifié en
  préprod, et aucun nouveau flux ne doit s'appuyer dessus. Ne jamais supposer
  qu'un jeton d'un autre backend est accepté ici. `webapp-v2` est retirée
  depuis le 2026-09-16.

## Déploiement

La procédure vit dans la skill `deployer-realtime` (image construite et scannée
en CI, préparation manuelle de nginx, vérifications d'après recréation, retour
arrière). Deux faits restent ici : ils cassent la production même sans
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
