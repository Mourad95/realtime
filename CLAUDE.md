# Conventions agents — hub/events

Conventions **locales** à ce service. Priment sur le système par défaut.
Référentiel global : `../../wiki/llms.txt` et `../../wiki/CLAUDE.md`.

## Rôle

Service NestJS (adapter **Fastify**, pas Express) qui consomme les canaux Redis
pub/sub publiés par `hub/api` (Sails) et exposera un flux SSE aux navigateurs.
C'est la première brique NestJS de la migration de `hub/api` hors de Sails —
socle du futur backend, pas un prototype. Voir le plan de migration dans
`hub/api` : `.superpowers/sdd/2026-08-03-sse-channel-migration/`.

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
- `buildApp()` n'ouvre pas de socket HTTP (pas d'`app.listen`) — testable
  avec `app.inject(...)`, la façon Fastify de tester sans réseau.
- `forceCloseConnections: true` (options Fastify de `NestFactory.create`) **et**
  `app.enableShutdownHooks()` sont **tous les deux obligatoires**, pas
  optionnels — ce sont deux moitiés du même mécanisme :
  `enableShutdownHooks()` déclenche `app.close()` sur un signal système
  (SIGTERM...), et `forceCloseConnections` fait en sorte que cette fermeture
  n'attende pas indéfiniment un flux SSE ouvert. Sans `enableShutdownHooks()`
  (désactivé par défaut par NestJS), un SIGTERM en conteneur (PID 1, aucune
  disposition de signal par défaut) laisse le process bloqué jusqu'au SIGKILL
  de fin de grâce de l'orchestrateur — `forceCloseConnections` ne se
  déclenche alors jamais faute d'être appelé. Verrouillé par
  `src/shutdown.spec.ts` (process enfant réel + vrai SIGTERM, pas juste la
  présence de la ligne) et vérifié en conteneur Docker réel (PID 1, `docker
  stop` < 200 ms au lieu des 10 s de grace period).
- Le conteneur tourne en utilisateur non privilégié `node` (uid 1000, fourni
  par l'image `node:24-slim`) — voir `Dockerfile`, stage `runtime`.
- `SnapshotClient` (`src/snapshot/snapshot.client.ts`) va chercher, à
  l'ouverture d'un flux SSE (task 8), l'état courant des conversions actives
  d'un utilisateur auprès de `GET /api/internal/events-snapshot` (`hub/api`).
  `fetch(userId)` **ne rejette jamais** — timeout, réseau, HTTP non-2xx, JSON
  illisible ou corps de forme inattendue retournent tous `{conversions: []}`
  (mode dégradé délibéré : task 8 fusionne ce flux avec le flux live Redis
  par un `merge` RxJS, où une source qui erre termine le flux entier). Timeout
  fixe à 2s (`SNAPSHOT_TIMEOUT_MS`) via `AbortController`, car ce fetch est
  sur le chemin d'ouverture de chaque connexion SSE. N'envoie **jamais**
  `x-forwarded-for` — côté `hub/api`, c'est l'absence de cet en-tête qui
  neutralise le limiteur par IP (120 req/min/IP) pour distinguer le trafic
  interne du trafic nginx ; l'ajouter ferait tomber toute reconnexion de
  masse dans ce seau partagé au lieu du seau dédié 20 req/min/userId.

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
- **`Dockerfile` non testé en CI** (buildé et fait tourner manuellement en
  session, voir `task-5-report.md` du plan de migration pour les logs) — pas
  de pipeline qui le construit à chaque commit pour l'instant.

## Citation de code

Chemin relatif depuis `ltm/` + plage de lignes :
`hub/events/src/main.ts:1-20`. Pas de `/Users/dim/...`.
