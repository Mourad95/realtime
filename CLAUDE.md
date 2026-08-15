# Conventions agents — hub/realtime

Conventions **locales** à ce service. Priment sur le système par défaut.
Référentiel global : `../../wiki/llms.txt` et `../../wiki/CLAUDE.md`.

## Rôle

Service NestJS (adapter **Fastify**, pas Express) qui consomme les canaux Redis
pub/sub publiés par `hub/api` (Sails) et expose `GET /api/events`, le flux SSE
qui remplace l'ancien canal socket.io. C'est la première brique NestJS de la
migration de `hub/api` hors de Sails — socle du futur backend, pas un
prototype. Voir le plan de migration dans `hub/api` :
`.superpowers/sdd/2026-08-03-sse-channel-migration/`.

## Toolchain

- **Node ≥ 24.13.1**, **pnpm@10.30.3** (`packageManager` + `engines` fixés dans
  `package.json`). Jamais `npm install`.
- **Vitest**, pas Jest.

```bash
pnpm install
pnpm test      # vitest run
pnpm build     # tsc -> dist/
pnpm start     # node dist/main.js
pnpm dev       # tsc --watch
```

## Architecture

- Application **hybride** : HTTP (Fastify) + microservice `Transport.REDIS`
  (`app.connectMicroservice` + `startAllMicroservices`), pattern officiel NestJS.
  `buildApp({ connectRedis })` (`src/main.ts`) rend ce choix **explicite** :
  - `connectRedis: true` (défaut, utilisé par `bootstrap()` en production) —
    le microservice Redis DOIT démarrer. Si `REDIS_HOST` n'est pas positionné,
    `buildApp()` **jette une erreur explicite** plutôt que de démarrer
    silencieusement sans rien consommer (un service qui répond 200 sur
    `/health` sans écouter aucun canal serait indétectable en prod).
  - `connectRedis: false` — réservé aux tests qui veulent vérifier le
    comportement HTTP (santé, arrêt propre) sans dépendre d'un Redis
    joignable (`src/main.spec.ts`). Le chemin `connectRedis: true` est
    exercé séparément par `src/redis-microservice.spec.ts`, avec un double
    `ioredis` en mémoire (voir `test/fixtures/`, require patché au niveau
    `Module._load` — `vi.mock` ne suffit pas pour un `require()` CJS
    littéral fait par une dépendance tierce).
- `buildApp()` n'ouvre pas de socket HTTP (pas d'`app.listen`). `/health` se
  teste avec `app.inject(...)`, la façon Fastify de tester sans réseau ;
  `GET /api/events` **exige une vraie socket TCP** (`app.listen(0)` +
  `fetch()`), `app.inject()` étant inutilisable sur une route `@Sse()` — voir
  le détail plus bas.
- `forceCloseConnections: true` **et** `app.enableShutdownHooks()` sont
  **tous les deux obligatoires**, pas optionnels — ce sont deux moitiés du
  même mécanisme : `enableShutdownHooks()` déclenche `app.close()` sur un
  signal système (SIGTERM...), et `forceCloseConnections` fait en sorte que
  cette fermeture n'attende pas indéfiniment un flux SSE ouvert. Sans
  `enableShutdownHooks()` (désactivé par défaut par NestJS), un SIGTERM en
  conteneur (PID 1, aucune disposition de signal par défaut) laisse le
  process bloqué jusqu'au SIGKILL de fin de grâce de l'orchestrateur —
  `forceCloseConnections` ne se déclenche alors jamais faute d'être appelé.
  ⚠️ **`forceCloseConnections` DOIT être posé sur le constructeur
  `FastifyAdapter`** (`new FastifyAdapter({ forceCloseConnections: true })`),
  **pas** sur le 3ᵉ argument `NestApplicationOptions` de `NestFactory.create()`
  — alors même que la **documentation officielle de NestJS**
  (`faq/keep-alive-connections`) montre l'inverse. C'est une option de
  **Fastify**, pas de NestJS. Chaîne vérifiée dans les paquets installés
  (NestJS 11.1.28, Fastify 5.10.0, le 2026-08-07) :
  `NestApplication.close()` → `httpAdapter.close()` → `FastifyAdapter.close()`
  → `this.instance.close()` → `fastify.close()`, **qui lit l'option**. Le seul
  chemin qui l'amène jusque-là est le spread des options du constructeur dans
  `fastify({...instanceOrOptions})` (`fastify-adapter.js`). Dans `@nestjs/*`,
  le nom n'apparaît QUE dans un fichier de typage
  (`common/interfaces/nest-application-options.interface.d.ts`) — jamais dans
  du code exécutable, donc rien ne le transmet depuis `NestFactory.create()`.
  ⚠️ Une version antérieure de ce paragraphe affirmait que « seul
  `ExpressAdapter` le consomme » : c'est faux, et c'était invérifiable ici —
  `@nestjs/platform-express` n'est pas installé dans ce service, si bien que
  le grep censé l'avoir prouvé portait sur un répertoire inexistant. Un vide
  de recherche n'est pas une preuve.
  Posé au mauvais endroit, c'est du code
  mort qui ne lève ni n'avertit (piège découvert lors de la revue finale de
  branche, I3, en réparant `src/shutdown.spec.ts` : le test passait déjà
  AVANT la correction, parce que Fastify retombe sur son propre défaut
  interne `'idle'` — qui se comporte comme « fermer toutes les connexions »
  en l'absence de `serverFactory` — masquant que la ligne déclarée n'avait
  jamais eu d'effet réel). Verrouillé par `src/shutdown.spec.ts` : un vrai
  flux `/api/events` reste ouvert (cookie JWT valide, jamais consommé
  jusqu'à sa fin) au moment du SIGTERM, si bien que retirer l'option (ou la
  reposer au mauvais endroit) fait échouer le test par timeout
  (`app.close()` ne se résout plus, > 3000 ms mesuré, contre 0-4 ms avec) —
  pas seulement la présence de la ligne. Vérifié en conteneur Docker réel
  (PID 1, `docker stop` < 200 ms au lieu des 10 s de grace period).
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
  ⚠️ `app.inject()` (light-my-request) est **inutilisable** pour tester une
  route `@Sse()` dans cette version de NestJS/Fastify : `SseStream` (Nest
  core) appelle inconditionnellement `req.socket.setKeepAlive(true)`, absent
  du socket simulé — le crash qui en résulte produit un 500 générique
  masquant le vrai comportement. Les tests d'intégration de ce contrôleur
  utilisent une vraie socket TCP (`app.listen(0)` + `fetch()`).
- En-têtes de réponse `Cache-Control: no-cache, no-store` et
  `X-Accel-Buffering: no` sur `/api/events` : NestJS les pose déjà sans
  configuration sur toute réponse `@Sse()` réussie (`SseStream.commitHeaders()`
  écrit sur la réponse Node brute, contournant tout le pipeline Fastify, hook
  `onSend` inclus). Un hook `onSend` explicite (`registerSseHeaders`,
  `src/main.ts`) reste nécessaire pour la réponse d'échec d'authentification
  (un corps JSON classique, qui lui passe par le pipeline Fastify normal) —
  ceinture (le hook, pour l'erreur) et bretelles (le défaut NestJS, pour le
  flux), pas une dépendance silencieuse à la configuration nginx du projet,
  connue pour diverger du dépôt.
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

Variables d'environnement (voir `.env.example`, jamais de secret en dur ni en
ligne de commande) :

| Var | Défaut | Rôle |
|---|---|---|
| `PORT` | `1340` | Port HTTP (1338 = `hub/api`, 3022 = `hub/front`, 3340 = `hub/mcp`) |
| `REDIS_HOST` | — | Hôte Redis pub/sub (mêmes canaux que `hub/api`) |
| `REDIS_PORT` | `6379` | Port Redis |
| `REDIS_PWD` | — | Mot de passe Redis (vide en local) |
| `SAILS_INTERNAL_URL` | `http://api:1338` | Base URL interne de `hub/api`, utilisée par `SnapshotClient` (`GET /api/internal/events-snapshot`) |
| `INTERNAL_SNAPSHOT_SECRET` | — | Secret partagé avec `hub/api` (même valeur), en-tête `x-internal-secret` |
| `JWT_SECRET` | **requis** | Secret JWT de **hub/api** (jamais api-legacy ni webapp-v2), vérifie le cookie d'auth sur `GET /api/events` — `buildApp()` refuse de démarrer sans lui (même garde que `REDIS_HOST`) |
| `COOKIE_NAME` | `token` | Nom du cookie JWT, aligné sur `hub/api`, `config/env.js` § `config.cookie.name` |

## Dette connue

- **Pas de `pnpm lint`.** `typescript-eslint@8.66.0` (dernière version au
  2026-08) refuse explicitement de tourner contre `typescript@7.0.2` (port
  natif Go) — erreur au chargement, pas juste un warning de peer dependency :
  « typescript-eslint does not support TS 7.0 », suivi de leur propre lien
  vers le mode side-by-side TS6 et le ticket de suivi
  `typescript-eslint/typescript-eslint#10940` (support TS ≥7.1). Un double
  install TS6 juste pour le lint a été jugé trop fragile pour ce scaffold ;
  script `lint` retiré plutôt que laissé cassé. À rétablir dès que
  typescript-eslint annonce TS7 en peer — revérifier le ticket ci-dessus.
- **`Dockerfile` non buildé dans le stage CI.** Depuis le 2026-08-05,
  `azure-pipelines.yml` le construit **au déploiement**, sur l'hôte : un
  Dockerfile cassé fait donc échouer le déploiement, pas la CI. Le risque reste
  borné — `docker compose up -d --build` s'arrête avant de recréer quoi que ce
  soit si le build échoue, donc le conteneur en place continue de servir. Un
  build en CI le détecterait plus tôt, au prix d'une CI plus longue ; arbitrage
  volontaire, à revoir si le Dockerfile bouge souvent.

## Déploiement

`azure-pipelines.yml` : CI (install, build tsc, vitest) puis déploiement
**`develop` → préprod, `main` → prod**, comme LTM-HUB-API et LTM-HUB-FRONT
(convention adoptée le 2026-08-06 ; jusque-là le canal ne visait que la préprod,
et c'est `main` qui l'y déployait). L'étape SSH est partagée par les deux
environnements — `azure-templates/deploy-ssh-realtime.yml`, paramétré par hôte
et par branche : soixante lignes de bash dupliquées auraient fini par diverger.

Le déploiement met à jour `/home/realtime` (`git reset --hard origin/<branche>`),
puis lance `docker compose up -d --build --force-recreate --no-deps realtime`
depuis `/home/LTM-HUB-API` — c'est ce dépôt-là qui porte le `docker-compose.yml`
décrivant ce service. `--no-deps` est essentiel : couper `redis` ferait
abandonner ioredis côté API après 10 essais (incident du 25/07).

⚠️ **La production demande deux préparations manuelles**, qu'aucun pipeline ne
peut faire à la place :

1. le clone `/home/realtime` (l'étape SSH le suppose existant), **possédé par
   `deploy`** — voir l'avertissement plus bas sur `dubious ownership` ;
2. le `location /api/events` de nginx, sans lequel le flux est mis en tampon et
   le navigateur ne reçoit rien avant la fin — config dans
   `../../wiki/02-architecture/canal-temps-reel.md`.

Et un ordre à respecter : **realtime → api → front**. `hub/api` et `hub/front`
ont retiré socket.io de leur code ; les déployer en production avant que ce
service ne soit en ligne couperait toute progression temps réel.

⚠️ Ce service ne génère **pas** de `.env` : le compose lui fait charger celui de
LTM-HUB-API, ce qui garantit par construction que `JWT_SECRET` et
`INTERNAL_SNAPSHOT_SECRET` sont identiques des deux côtés. Ne jamais recopier
ces valeurs ici — une copie finirait par diverger.

Le pipeline vérifie deux choses après recréation : le healthcheck Docker, puis
que `/health` renvoie bien `redis.status = connected`. Sans ce second contrôle,
un service démarré mais déconnecté de Redis passerait pour sain tout en étant
muet.

⚠️ **Le checkout serveur doit appartenir à `deploy`**, l'utilisateur du
déploiement — comme `/home/LTM-HUB-API`. Un clone fait en `root` fait échouer le
pipeline dès la première commande git :

```
fatal: detected dubious ownership in repository at '/home/realtime'
```

C'est la protection Git contre CVE-2022-24765, et elle est légitime : la parade
n'est pas d'ajouter un `safe.directory`, qui masquerait la vraie anomalie, mais
`chown -R deploy:deploy /home/realtime`. `deploy` dispose de sa propre clé Azure
(`~/.ssh/azure_repos_ltmhub`) et appartient au groupe docker ; aucun sudo n'est
requis. Le piège s'est produit à la mise en place du 05/08.

## Citation de code

Chemin relatif depuis `ltm/` + plage de lignes :
`hub/realtime/src/main.ts:1-20`. Pas de `/Users/dim/...`.

**À l'intérieur de ce dépôt**, les plages de lignes restent la règle : elles
sont vérifiables ici, par un test ou un check.

⚠️ **Jamais de plage de lignes en travers d'une frontière de dépôt.** Citer le
fichier **et le symbole** : `hub/api`, `config/env.js` § `config.cookie.name`.
Un symbole survit à un refactor, un numéro de ligne non — et rien ici ne peut
attraper la dérive : la CI de ce service n'a jamais `hub/api` sous la main, et
`make wiki-citations` ne scanne que `wiki/` (en pure syntaxe : fichier
existant, plage dans les bornes, sémantique jamais vérifiée). Cas réel : cinq
fichiers de ce dépôt ont cité `hub/api/config/env.js:181-183` pour le nom du
cookie pendant des mois. Ces lignes portaient la validation des endpoints
Modal, et le symbole nommé (`envConfig`) n'a jamais existé dans hub/api.

⚠️ **Aucun décompte dans la prose** (« 15 sites d'émission »). Un chiffre
périme au premier appelant ajouté ; l'invariant, lui, tient et se teste —
« toute publication passe par `hub/api/services/realtimeEvents.js`, seul point
d'émission autorisé ». Donner l'invariant, plus la commande qui produit le
chiffre du jour si quelqu'un en a besoin.
