import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { AppModule } from './app.module';
import { RedisHealthService, RedisConnectionStatus } from './redis/redis-health.service';
import { redisTlsOptions } from './redis/redis-tls';
import { SafeServerRedis } from './redis/safe-server-redis';
import { createMarkerReader } from './session/marker-reader';
import { WebSessionGate } from './session/web-session-gate';

// Sans ces deux réglages, `ServerRedis` (NestJS, voir
// node_modules/@nestjs/microservices/server/server-redis.js,
// `createRetryStrategy()`) renvoie `undefined` dès la PREMIÈRE coupure quand
// `retryAttempts` est absent/0 — ioredis interprète un retryStrategy qui
// renvoie autre chose qu'un nombre comme "abandonner définitivement", pas
// "retenter plus tard". Sans ce réglage, un incident Redis transitoire
// deviendrait PERMANENT (le microservice ne réessaierait jamais, redémarrage
// manuel requis) — l'exact inverse de ce que corrige la revue finale (C2) :
// rendre une coupure Redis observable ET actionnable suppose que le service
// se rétablisse tout seul quand Redis revient, pas seulement qu'il le
// signale.
//
// `retryAttempts` très large plutôt qu'`Infinity` — et PAS pour la raison
// que ce commentaire a longtemps donnée. Il affirmait que « le typage de la
// librairie attend un nombre fini » : c'est faux, `retryAttempts?: number`
// (microservice-configuration.interface.d.ts) et `Infinity` est un `number`
// valide en TypeScript comme à l'exécution (`times > Infinity` est
// simplement toujours faux). La vraie raison est un choix d'observabilité :
// une borne FINIE préserve un état terminal distinguable. Une fois les
// tentatives épuisées, ServerRedis passe à 'disconnected' — donc /health à
// 503 et fermeture des flux actifs — là où `Infinity` masquerait un service
// définitivement muet derrière un 'reconnecting' éternel, indiscernable
// d'une coupure de trois secondes. 100 000 tentatives à 5 s couvrent
// ~5,7 jours d'indisponibilité CONSÉCUTIVE (ioredis remet son compteur à
// zéro sur 'ready'), soit "tant que le process tourne" en pratique, sans
// renoncer au signal.
export const REDIS_RETRY_ATTEMPTS = 100_000;
export const REDIS_RETRY_DELAY_MS = 5_000;

interface FastifyLikeInstance {
  addHook(
    name: 'onSend',
    handler: (req: { url: string }, reply: { header(name: string, value: string): void }, payload: unknown, done: (err?: Error) => void) => void,
  ): void;
}

// NestJS pose déjà, sans configuration, `Cache-Control` et
// `X-Accel-Buffering: no` sur toute réponse `@Sse()` (voir
// node_modules/@nestjs/core/router/sse-stream.js `commitHeaders()`, qui
// écrit ces en-têtes directement sur la réponse Node brute — ce chemin
// contourne entièrement le pipeline Fastify, `onSend` inclus). Ce hook est
// donc redondant pour le flux SSE réussi ; il reste nécessaire pour la
// réponse d'erreur (cookie absent/invalide → `UnauthorizedException`, un
// corps JSON classique qui, lui, passe bien par `onSend`) : sans lui, une
// erreur d'auth sur /api/events pourrait être mise en tampon par un proxy
// comme n'importe quelle autre réponse JSON. Ceinture (ce hook, pour
// l'erreur) et bretelles (le défaut NestJS, pour le flux) plutôt qu'une
// dépendance silencieuse à la configuration nginx du projet, connue pour
// diverger du dépôt.
export function registerSseHeaders(app: { getHttpAdapter(): { getInstance(): FastifyLikeInstance } }): void {
  app.getHttpAdapter().getInstance().addHook('onSend', (req, reply, payload, done) => {
    if (req.url.startsWith('/api/events')) {
      reply.header('Cache-Control', 'no-cache, no-store');
      reply.header('X-Accel-Buffering', 'no');
    }
    done();
  });
}

// Une seule définition pour le transport et le lecteur des marqueurs de
// session : même utilisateur ACL, même TLS.
function redisConnection(redisTls: ReturnType<typeof redisTlsOptions>) {
  return {
    host: process.env.REDIS_HOST,
    port: Number(process.env.REDIS_PORT ?? 6379),
    // Utilisateur ACL dédié (hub/api scripts/redis-acl). Vide ou absent :
    // `AUTH <pass>` au nom de `default`.
    username: process.env.REDIS_USERNAME || undefined,
    password: process.env.REDIS_PWD,
    ...redisTls,
  };
}

export interface BuildAppOptions {
  /**
   * Active la connexion au microservice Redis (stratégie `SafeServerRedis`) au
   * démarrage. `true` par défaut : le service DOIT écouter Redis pour
   * remplir son rôle, donc `buildApp()` échoue bruyamment si `REDIS_HOST`
   * n'est pas configuré plutôt que de démarrer silencieusement sans rien
   * consommer — un service qui répond 200 sur /health tout en n'écoutant
   * aucun canal serait indétectable en prod.
   *
   * Ne mettre à `false` que depuis un test qui le fait délibérément, pour
   * vérifier le comportement HTTP (santé, arrêt propre) sans dépendre d'un
   * serveur Redis joignable.
   */
  connectRedis?: boolean;
}

/**
 * Construit l'application NestJS (HTTP Fastify + microservice Redis) sans
 * démarrer d'écoute réseau HTTP — utilisé tel quel par les tests (via une
 * vraie socket TCP, `app.listen(0)` + `fetch()` : `app.inject()` casse
 * toute route `@Sse()` dans cette version de NestJS/Fastify, voir
 * `registerSseHeaders` ci-dessus et `main.spec.ts`) et par `bootstrap()` en
 * production.
 */
export async function buildApp(options: BuildAppOptions = {}): Promise<NestFastifyApplication> {
  const { connectRedis = true } = options;

  // Contrairement à REDIS_HOST (requis seulement si connectRedis), ce garde
  // est INCONDITIONNEL : GET /api/events est câblé dans AppModule quel que
  // soit connectRedis, et verifySessionCookie() (src/session/session-cookie.ts)
  // lit process.env.JWT_SECRET sans
  // aucune autre protection. Sans ce garde, un déploiement où JWT_SECRET est
  // absent démarrerait silencieusement avec /health à 200 tout en renvoyant
  // 401 sur CHAQUE connexion à /api/events (jwt.verify(token, undefined, ...)
  // lève, rattrapé par le catch générique de verifySessionCookie) — indétectable
  // sans lire les logs applicatifs, alors qu'aucun ne les distingue d'un
  // cookie légitimement absent. Même raisonnement que REDIS_HOST ci-dessus :
  // un service qui répond 200 sur /health tout en étant cassé sur son unique
  // chemin fonctionnel serait indétectable en prod.
  if (!process.env.JWT_SECRET) {
    throw new Error(
      'JWT_SECRET est requis pour démarrer hub/realtime (authentification de GET /api/events). ' +
        'Positionner JWT_SECRET (voir .env.example, même valeur que hub/api — jamais celle ' +
        "d'api-legacy ni de webapp-v2).",
    );
  }

  // Mineur (revue finale de branche) : ce garde vivait plus bas, APRÈS
  // `NestFactory.create()` + `app.enableShutdownHooks()` — un `buildApp()`
  // qui rejetait sur REDIS_HOST manquant laissait donc une application Nest
  // à moitié construite, avec des listeners de signal système déjà posés
  // (`enableShutdownHooks()`), sans jamais être fermée (`app` n'existe pas
  // encore côté appelant au moment du throw, donc `app.close()` est
  // impossible à invoquer). Remonté ici, avant toute allocation de
  // ressource, sur le même principe que le garde JWT_SECRET juste au-dessus :
  // rien n'est construit tant que la configuration n'est pas valide, donc
  // rien à nettoyer si elle ne l'est pas. Verrouillé par
  // `main.spec.ts` : compte les listeners `SIGTERM` avant/après un
  // `buildApp()` qui rejette sur REDIS_HOST absent.
  if (connectRedis && !process.env.REDIS_HOST) {
    throw new Error(
      'REDIS_HOST est requis pour démarrer hub/realtime (microservice Redis). ' +
        'Positionner REDIS_HOST (voir .env.example), ou appeler ' +
        'buildApp({ connectRedis: false }) explicitement — réservé aux tests qui ' +
        "n'exercent pas le canal Redis.",
    );
  }

  // Lu avant toute allocation : un REDIS_TLS=true sans AC rejette comme un REDIS_HOST absent.
  const redisTls = connectRedis ? redisTlsOptions() : {};

  // ⚠️ `forceCloseConnections` DOIT être posé sur le constructeur
  // `FastifyAdapter`, PAS sur le 3ᵉ argument `NestApplicationOptions` de
  // `NestFactory.create()` — alors même que la documentation officielle de
  // NestJS (faq/keep-alive-connections) montre l'inverse. Chaîne vérifiée de
  // bout en bout dans les paquets installés (2026-08-07) :
  //
  //   NestApplication.close()        (core/nest-application.js)
  //     └─> httpAdapter.close()
  //           └─> FastifyAdapter.close() -> this.instance.close()
  //                 (platform-fastify/adapters/fastify-adapter.js)
  //                 └─> fastify.close() LIT `forceCloseConnections`
  //                       (fastify/fastify.js, options destructurées puis
  //                        testées au moment du close)
  //
  // Autrement dit, c'est une option de FASTIFY, pas de NestJS. Le seul chemin
  // qui l'y amène est le spread des options du constructeur dans `fastify({
  // ...instanceOrOptions })` (fastify-adapter.js). Dans `@nestjs/*`, le nom
  // n'apparaît QUE dans un fichier de typage
  // (common/interfaces/nest-application-options.interface.d.ts) — jamais dans
  // du code exécutable, donc rien ne le transmet depuis `NestFactory.create()`.
  //
  // Correction d'une version antérieure de ce commentaire, qui affirmait « ce
  // n'est câblé qu'à `ExpressAdapter` » : c'est invérifiable ici
  // (`@nestjs/platform-express` n'est pas installé dans ce service) et
  // probablement faux, puisque l'option est consommée par Fastify lui-même.
  //
  // Passé au mauvais endroit, ce réglage est du code mort qui ne lève ni
  // n'avertit. Vérifié empiriquement (contrefactuel manuel,
  // connexion SSE ouverte + `app.close()` chronométré) : posé sur
  // `NestFactory.create()`, `close()` semble fonctionner — mais UNIQUEMENT
  // parce que Fastify retombe sur son propre défaut interne (`'idle'`, qui
  // se comporte comme "fermer tout" en l'absence de `serverFactory`) et NON
  // grâce à cette ligne. Posé sur le constructeur `FastifyAdapter`, retirer
  // l'option fait réellement échouer `apps/realtime/src/shutdown.spec.ts` (hang mesuré :
  // `app.close()` ne se résout plus, > 3000 ms, contre 0-4 ms avec) — la
  // preuve que ce fix corrige un défaut réel, pas seulement un test créant
  // l'illusion d'une garantie.
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({ forceCloseConnections: true }),
  );

  registerSseHeaders(app);

  // Les shutdown hooks (onModuleDestroy / onApplicationShutdown, déclenchés
  // par un signal système comme SIGTERM) sont désactivés par défaut par
  // NestJS. Sans cet appel, un SIGTERM ne déclenche jamais app.close() : dans
  // un conteneur (PID 1), le process n'a alors aucun handler de signal et
  // attend le SIGKILL de fin de grâce de l'orchestrateur — forceCloseConnections
  // ne se déclenche jamais faute d'être appelé. Voir ShutdownLogger
  // (app.module.ts) pour la preuve observable que ce hook tourne réellement.
  app.enableShutdownHooks();

  if (connectRedis) {
    // REDIS_HOST est garanti présent ici (garde remonté plus haut, avant
    // toute allocation de ressource).
    const redisHealth = app.get(RedisHealthService);
    const connection = redisConnection(redisTls);
    // SafeServerRedis : un SUBSCRIBE refusé par l'ACL (NOPERM) est journalisé,
    // retenté et lisible sur /health au lieu de tuer le processus (voir safe-server-redis.ts).
    const microservice = app.connectMicroservice({
      strategy: new SafeServerRedis({
        ...connection,
        retryAttempts: REDIS_RETRY_ATTEMPTS,
        retryDelay: REDIS_RETRY_DELAY_MS,
      }, { onRefusedChange: (channels) => redisHealth.setRefusedChannels(channels) }),
    });

    // C2 (revue finale de branche) : `microservice.status` (ServerRedis,
    // voir server-redis.js) est le VRAI statut du transport qui reçoit
    // conversion.step / credits.updated — c'est lui qui alimente `/health`
    // (app.module.ts) et le déclencheur de fermeture des flux SSE actifs
    // (EventsController.buildStream, `RedisHealthService.unavailable$`).
    // Souscrit AVANT `startAllMicroservices()` : `status` est un
    // ReplaySubject(1) côté NestJS, donc aucun événement n'est perdu même si
    // la connexion aboutit avant que cette ligne ne s'exécute.
    // `INestMicroservice.status` est typé `Observable<string>` côté Nest
    // (interface publique volontairement large, un microservice pouvant
    // utiliser n'importe quel transport) — le cast est sûr ici : ServerRedis
    // (server-redis.js, RedisStatus) n'émet jamais que 'connected' |
    // 'disconnected' | 'reconnecting' sur ce transport précis.
    microservice.status.subscribe((status: string) => redisHealth.setStatus(status as RedisConnectionStatus));

    await app.startAllMicroservices();

    // Après le microservice : ses clients restent les premiers créés, ce que
    // lisent les specs du transport (`FakeIoRedis.instances[0]`).
    app.get(WebSessionGate).attach(createMarkerReader(connection, REDIS_RETRY_DELAY_MS));
  }

  await app.init();
  return app;
}

// Exporté pour test (main.spec.ts) : mineur revue finale — un échec de
// démarrage doit être détectable sans dépendre d'une trace Node non capturée.
export async function bootstrap() {
  // Mineur (revue finale de branche) : un échec de démarrage remontait en
  // rejet de promesse non capturé (`void bootstrap()` ci-dessous) — visible
  // uniquement comme une trace Node générique. Sans CI et avec déploiement
  // manuel sur cet hôte (cf. runbook hub/api), cette trace est le SEUL
  // signal d'un démarrage raté : `logger.fatal` + `exit(1)` la rend
  // explicite dans les logs et donne un code de sortie non nul exploitable
  // par un orchestrateur (Docker restart policy, supervision manuelle).
  const logger = new Logger('bootstrap');
  try {
    const app = await buildApp();
    await app.listen(Number(process.env.PORT ?? 1340), '0.0.0.0');
  } catch (err) {
    logger.fatal(`Échec du démarrage de hub/realtime: ${(err as Error).message}`, (err as Error).stack);
    process.exit(1);
  }
}

if (require.main === module) {
  void bootstrap();
}
