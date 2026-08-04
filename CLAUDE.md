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
- `buildApp()` (`src/main.ts`) est exporté et testable **sans** ouvrir de
  socket ni dépendre d'un Redis joignable — voir `src/main.spec.ts`
  (`app.inject(...)`, la façon Fastify de tester sans réseau).
- `forceCloseConnections: true` est **obligatoire** dans les options Fastify
  passées à `NestFactory.create` : sans lui, les flux SSE ouverts empêchent le
  process de s'arrêter proprement à chaque redéploiement.

## Configuration

Variables d'environnement (voir `.env.example`, jamais de secret en dur ni en
ligne de commande) :

| Var | Défaut | Rôle |
|---|---|---|
| `PORT` | `1340` | Port HTTP (1338 = `hub/api`, 3022 = `hub/front`, 3340 = `hub/mcp`) |
| `REDIS_HOST` | — | Hôte Redis pub/sub (mêmes canaux que `hub/api`) |
| `REDIS_PORT` | `6379` | Port Redis |
| `REDIS_PWD` | — | Mot de passe Redis (vide en local) |

## Citation de code

Chemin relatif depuis `ltm/` + plage de lignes :
`hub/events/src/main.ts:1-20`. Pas de `/Users/dim/...`.
