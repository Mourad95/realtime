---
paths:
  - "apps/realtime/src/**/*.spec.ts"
  - "apps/realtime/test/**/*"
---

# Tester ce service : `app.inject()` ou vraie socket, selon la route

`buildApp()` n'ouvre pas de socket HTTP — pas d'`app.listen`. Deux régimes de
test coexistent donc, et les confondre produit un échec trompeur.

- **`/health` et les routes classiques** : `app.inject(...)`, la façon Fastify
  de tester sans réseau.
- **`GET /api/events`** : **vraie socket TCP obligatoire** — `app.listen(0)`
  puis `fetch()`.

⚠️ **`app.inject()` (light-my-request) est inutilisable sur une route `@Sse()`**
dans cette version de NestJS/Fastify. `SseStream` (`@nestjs/core`) appelle
inconditionnellement `req.socket.setKeepAlive(true)`, absent du socket simulé.
Le crash qui en résulte produit un **500 générique** qui masque le vrai
comportement : on croit à une régression du contrôleur alors que c'est l'outil
de test qui casse.

## Les deux chemins de `buildApp({ connectRedis })`

`connectRedis: false` est réservé aux tests qui vérifient le comportement HTTP
— santé, arrêt propre — sans dépendre d'un Redis joignable (`apps/realtime/src/main.spec.ts`).
En dehors, `buildApp()` **jette** si `REDIS_HOST` est absent : un service temps
réel qui démarrerait sans écouter aucun canal répondrait 200 sur `/health` tout
en étant muet, ce qui serait indétectable en production.

Le chemin `connectRedis: true` est exercé séparément par
`apps/realtime/src/redis-microservice.spec.ts`, avec un double `ioredis` en mémoire.

⚠️ **Le double vit dans `apps/realtime/test/fixtures/`, et le `require` y est patché au niveau
`Module._load`** — `vi.mock` ne suffit pas pour un `require()` CJS littéral fait
par une dépendance tierce. C'est le gotcha le plus subtil du dépôt : qui ouvre
ces fixtures sans le savoir croira à une indirection inutile.
