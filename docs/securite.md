# Sécurité — hub/realtime

État au 2026-10-14, relevé sur `develop` (`6afe34a`). Source de vérité : le wiki
(`wiki/02-architecture/canal-temps-reel.md`, `wiki/02-architecture/redis-state-conventions.md`,
`wiki/06-runbooks/redis-tls.md`, `wiki/09-plans/2026-10-08-remediation-securite-plan.md`).
Cette page résume ce qui concerne ce dépôt et renvoie au wiki pour le détail.
Aucune valeur de secret ici : noms seulement.

## Surface exposée

NestJS 11 + Fastify, écoute sur `0.0.0.0:1340` dans le conteneur
(`hub/realtime/apps/realtime/src/main.ts:246`). Le compose de `hub/api` ne publie le port que
sur `127.0.0.1:1340` (`hub/api/docker-compose.yml:187`) : seul nginx l'atteint.

- **`GET /api/events`** (SSE) : seule route utile au navigateur
  (`hub/realtime/apps/realtime/src/events/events.controller.ts`, `stream`). Cookie absent, jeton
  invalide, session expirée ou révoquée : 401 ; marqueurs de session illisibles
  dans Redis : 503 (`src/session/web-session.guard.ts`, `WebSessionGuard`).
  Réponse en `Cache-Control: no-cache, no-store`
  (`hub/realtime/apps/realtime/src/main.ts:59-67`).
- **`GET /health`** : 503 si Redis n'est pas sain, sinon expose des compteurs
  (`rejectedEvents`, `snapshot`, `sseStreams`)
  (`hub/realtime/apps/realtime/src/app.module.ts:30-74`). Le healthcheck du compose l'appelle
  (`hub/api/docker-compose.yml:215`). Le wiki ne documente aucune location nginx
  pour `/health`. Relevé `nginx -T` prod du 2026-10-14 15:20 UTC (`scw-galaxy-prod`) :
  seul `location /api/events` est routé vers `127.0.0.1:1340`, donc `/health` n'est
  pas exposé.
- **Aucun CORS, helmet, rate limit ni `trustProxy`** dans `apps/realtime/src/` (grep
  `process.env`, `helmet`, `cors`, `throttle`, `trustProxy`, 2026-10-14). Le
  service ne lit ni `X-Forwarded-For` ni l'adresse du client.
- **`/api/internal/`** n'est pas servi par ce service. Il vit dans `hub/api`
  (`events-snapshot`) et nginx le bloque : `location ^~ /api/internal/` posé le
  2026-08-06 en préprod et en prod, 404 servi par nginx relevé en préprod le
  2026-08-07 et en prod (`wiki/02-architecture/canal-temps-reel.md:289-300,322-339`).
- **nginx** (relevé prod du 2026-10-14 15:20 UTC : `location ^~ /api/internal/ { deny all; return 404; }`,
  `curl` externe sur `/api/internal/events-snapshot` = 404) : `location /api/events` (`wiki/02-architecture/canal-temps-reel.md:262-275`).
  Le relevé `nginx -T` du 2026-10-09 16:51 UTC montre `$proxy_add_x_forwarded_for`
  encore posé (même page, l. 281-287), sans effet ici puisque le service n'en lit rien.

## Jetons et sessions

- **Authentification** : cookie `token` (nom surchargeable par `COOKIE_NAME`,
  `hub/realtime/apps/realtime/src/session/session-cookie.ts`), jeton signé par `hub/api`.
  Vérification par `jsonwebtoken` avec `algorithms: ['HS256']` et le `JWT_SECRET`
  de `hub/api` (même fichier, `verifySessionCookie`).
  Le payload doit porter `userId` ; toute erreur donne `UnauthorizedException`.
  Un jeton d'audience `pianogo-mobile` (application mobile, session mobile du HUB)
  est refusé, comme `isMobileToken` le fait dans `hub/api`
  (`hub/api/api/services/UserAuthService.js`, `verifyAuthentication`). Aucun
  émetteur n'est exigé.
- **Session web** (wiki ADR-0047, lot 3 de
  `wiki/09-plans/2026-11-13-session-web-en-base-design.md`) : avant d'ouvrir le
  flux, `WebSessionGuard` applique les règles de `hub/api`
  (`src/session/web-session.ts`, `verdictWithoutMarkers` et `verdictFromMarkers`) :
  - jeton web (sans `aud`) : refusé à 30 jours de `authAt` (sinon `iat`), quel que
    soit son `exp` ; `sid` vide ou non textuel refusé ; jeton sans `sid` (émis
    avant les sessions en base) accepté sous le plafond ;
  - tout jeton : refusé si `web-session:revoked:<sid>` existe, ou si
    `web-session:valid-after:<userId>` (« déconnecter tous les appareils ») est
    postérieur ou égal à son authentification.

  Les marqueurs sont écrits par `hub/api`
  (`hub/api/services/identity/adapters/webSessionPorts.ts`,
  `markWebSessionRevoked` et `markSessionsCutoff`). Ils sont lus par un client
  Redis distinct du microservice (`src/session/marker-reader.ts`), sans file
  hors ligne, délai 1 s : Redis coupé, l'ouverture répond 503 sans attendre, et
  `hub/front` réessaie avec son backoff sans déconnecter l'utilisateur. Un flux
  ouvert est rejugé toutes les 60 s (`src/session/session-recheck.interceptor.ts`,
  `SESSION_RECHECK_MS`) : session révoquée ou expirée, le flux se termine, le
  navigateur se reconnecte et reçoit le 401 du guard. Une lecture en échec pendant
  le flux ne le ferme pas : une coupure Redis ferme déjà les flux.

  Limite connue : un marqueur absent vaut session valide. Si `hub/api` échoue à
  l'écrire (échec journalisé `[web-session] … non posé`, la base restant sa
  source de vérité), hub/realtime garde le flux jusqu'au plafond de 30 jours ou
  à la reconnexion suivante, que `hub/api` refusera. La fenêtre suppose un Redis
  injoignable pour `hub/api` mais lisible pour hub/realtime.
- **Cookie** : posé par `hub/api`, `sameSite` configurable (`CookieService.js:17-40`), `httpOnly: true`, `secure` de `hub/api/config/env.js:186-189` (`COOKIE_SECURE`, sinon
  `NODE_ENV === "prod"`), posé par `hub/api/api/services/CookieService.js:120-134`.
  Relevé prod du 2026-10-14 15:19 UTC (lecture, conteneur `ltm-hub-api`) :
  `NODE_ENV=prod`, `COOKIE_SECURE=true`, donc `Secure`. `SESSION_COOKIE_SECURE` est
  absente : seul le cookie de session Sails est non `Secure`, session active
  uniquement sur `/api/user-logout` (`hub/api/config/session.js:85-95`).
- **Cloisonnement par utilisateur** : `forUser` filtre les événements sur
  `userId` (`hub/realtime/apps/realtime/src/events/events.service.ts:34-45`). Un message Redis
  sans `userId` est rejeté et journalisé, jamais diffusé
  (`hub/realtime/apps/realtime/src/events/redis-listener.controller.ts:95-106`).
- **Reconnexion** : `Last-Event-ID` n'est jamais honoré ; le flux est complété à
  la connexion par un snapshot (`events.controller.ts`, `stream` et `buildMergedStream`).
- **Redis indisponible** : les flux sont fermés (`takeUntil(redisHealth.unavailable$)`,
  `events.controller.ts`, `buildMergedStream`).
- **`JWT_SECRET` préprod** distinct de la prod depuis le 2026-10-13 : SSE préprod
  200 avec un jeton du nouveau secret, 401 avec un autre
  (`wiki/09-plans/2026-10-08-remediation-securite-plan.md:798-815`).

## Secrets

Variables lues par le code (hors specs) : `JWT_SECRET`, `COOKIE_NAME`,
`REDIS_HOST`, `REDIS_PORT`, `REDIS_USERNAME`, `REDIS_PWD`, `REDIS_TLS`,
`REDIS_TLS_CA_FILE`, `SAILS_INTERNAL_URL`, `INTERNAL_SNAPSHOT_SECRET`, `PORT`.
Le service refuse de démarrer sans `JWT_SECRET` ni `REDIS_HOST`
(`hub/realtime/apps/realtime/src/main.ts:107-134`).

- **Injection** : bloc `environment:` interpolé du compose de `hub/api`
  (`hub/api/docker-compose.yml:189-205`), plus d'`env_file`. Le conteneur ne reçoit
  donc plus le `.env` entier de `hub/api` (PR hub/api 951 et realtime 952 en
  develop, 957 et 958 en prod, conteneur recréé le 2026-10-14 vers 12:08 UTC ;
  plan l. 790-797). `COOKIE_NAME` n'est pas passé : défaut `token`.
- **`INTERNAL_SNAPSHOT_SECRET`** : secret partagé avec `hub/api`, envoyé dans
  `x-internal-secret` (`hub/realtime/apps/realtime/src/snapshot/snapshot.client.ts:183`). Côté
  API, comparaison `timingSafeEqual` (`hub/api/api/controllers/internal/events-snapshot.js:60-72`)
  et refus 403 si le secret est absent (`:116-124`).
- Le dépôt ne contient que des AC publiques (`hub/realtime/apps/realtime/certs/redis-ca-preprod.pem`,
  `redis-ca-prod.pem`). `.env.example` ne porte que des noms.

## Redis et réseau interne

- **TLS vérifié** : `REDIS_TLS=true` exige `REDIS_TLS_CA_FILE`, sans repli en
  clair et sans `rejectUnauthorized: false` (`hub/realtime/apps/realtime/src/redis/redis-tls.ts:5-12`,
  tests `redis-tls.spec.ts:16,21,24`). Port 6380 (`hub/api/docker-compose.yml:189-205`) ;
  le 6379 en clair est fermé (`wiki/06-runbooks/redis-tls.md:31-32,195`).
- **Compte ACL dédié `realtime`**, limité à l'abonnement aux 6 canaux
  `conversion.step`, `conversion.phase`, `credits.updated`, `premium.changed`,
  `subscription.changed`, `video_export.progress` (`hub/api/scripts/redis-acl/rules.conf:16`), ce que le
  listener souscrit (`redis-listener.controller.ts:15-63`). La lecture des
  marqueurs de session exige en plus `%R~web-session:revoked:*`,
  `%R~web-session:valid-after:*` et `+get` (PR hub/api 2647) : lecture seule,
  limitée à ces deux familles de clés. Sans cette règle, Redis refuse le `GET` (`NOPERM`) et
  chaque ouverture de flux répond 503 : la règle se pose en préprod puis en prod
  avant le déploiement de ce service.
- **Snapshot** : appel `fetch` vers `SAILS_INTERNAL_URL` (défaut `http://api:1338`)
  en HTTP clair sur le réseau Docker, délai 2 s, jamais d'exception
  (`snapshot.client.ts:122,161-200`). Le secret circule donc non chiffré sur ce
  réseau interne.

## Données

Aucune base, aucun stockage : le service relaie des événements en mémoire. Les
événements portent des identifiants d'utilisateur et des états de conversion ou
de crédits (`redis-listener.controller.ts:15-63`). Le `userId` est écrit dans les
journaux en cas d'échec du snapshot (`snapshot.client.ts:189`).

## Dépendances

Image `node:26.13.0-alpine` (tag exact, sans digest), utilisateur non root `node`
(`hub/realtime/Dockerfile:86`). Node ≥ 26.13.0, pnpm 12.18.0
(`hub/realtime/package.json`).

**Scan de l'image à chaque build** depuis le 2026-10-19 (dd2a07e) : le stage
Package de chaque pipeline (realtime, reporting) scanne l'image par Trivy, et
une CVE HIGH/CRITICAL corrigeable bloque le déploiement
(`hub/realtime/azure-templates/trivy-scan.yml`). Il couvre l'OS et les
`node_modules` de l'image, donc les dépendances de production (analyseur
`node-pkg`, run 7081). Depuis le 2026-10-22, l'archive de Trivy est vérifiée
par une somme SHA-256 épinglée à chaque run et la base de vulnérabilités est
téléchargée à neuf à chaque scan. `hub/mcp` applique la même recette dans son
propre pipeline : une montée de Trivy se fait dans les deux dépôts.

**Pas d'audit planifié** ni de `pnpm audit` en CI, contrairement à `hub/api`
et `hub/front` : une image déjà en production n'est pas rescannée tant
qu'aucun build ne la remplace, et les dépendances de développement ne sont
auditées nulle part. `pnpm audit --audit-level=high` du 2026-10-22 sur
`develop` : 2 HIGH, toutes deux sous `vitest` (vite GHSA-587h-7wmj-h5pm,
source-map-js GHSA-68fv-2mgg-jv7q), hors image.

Scan Trivy 0.69.3 du 2026-10-19 (HIGH/CRITICAL, `--ignore-unfixed`) de l'image
alors en prod et en préprod (`fastify@5.11.3`, `@nestjs/microservices@11.1.28`,
`libssl3-3.5.7-r0`, relevés par `docker exec` dans `ltm-hub-realtime`) :
CVE-2026-102281 (`@nestjs/microservices`), quatre CVE fastify dont un
contournement d'authentification par URL malformée (CVE-2026-76169), OpenSSL
(CVE-2026-14456), et les dépendances de npm embarqué (tar, undici, ip-address,
brace-expansion). Corrigé par la montée `@nestjs/*` en 11.2.7, la plage
`^5.12.7` imposée à fastify (`pnpm-workspace.yaml` : Nest 11 épingle 5.11.3) et
le durcissement du stage runtime (`apk upgrade`, retrait de npm et de
yarn, comme hub/mcp ; corepack n'est plus livré depuis Node 25). Image reconstruite : 0 HIGH/CRITICAL.

## Points ouverts

- **Pas d'audit planifié des dépendances** (voir ci-dessus) : image en prod non
  rescannée entre deux builds, dépendances de développement non auditées (2
  HIGH sous `vitest` le 2026-10-22). `hub/front` a une politique
  (`hub/front/SECURITY.md`) que ce dépôt n'applique pas.
- **Pas de limite de débit sur `/api/events`** : `limit_conn` nginx en dry-run en
  préprod seulement, prod « à faire » (`wiki/02-architecture/canal-temps-reel.md:289-300`).
- **Secret de snapshot en HTTP clair** sur le réseau Docker, et `userId` dans les
  journaux warn.
