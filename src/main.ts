import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Transport } from '@nestjs/microservices';
import { AppModule } from './app.module';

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

export interface BuildAppOptions {
  /**
   * Active la connexion au microservice Redis (Transport.REDIS) au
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
  // soit connectRedis, et resolveUserId() lit process.env.JWT_SECRET sans
  // aucune autre protection. Sans ce garde, un déploiement où JWT_SECRET est
  // absent démarrerait silencieusement avec /health à 200 tout en renvoyant
  // 401 sur CHAQUE connexion à /api/events (jwt.verify(token, undefined, ...)
  // lève, rattrapé par le catch générique de resolveUserId) — indétectable
  // sans lire les logs applicatifs, alors qu'aucun ne les distingue d'un
  // cookie légitimement absent. Même raisonnement que REDIS_HOST ci-dessus :
  // un service qui répond 200 sur /health tout en étant cassé sur son unique
  // chemin fonctionnel serait indétectable en prod.
  if (!process.env.JWT_SECRET) {
    throw new Error(
      'JWT_SECRET est requis pour démarrer hub/events (authentification de GET /api/events). ' +
        'Positionner JWT_SECRET (voir .env.example, même valeur que hub/api — jamais celle ' +
        "d'api-legacy ni de webapp-v2).",
    );
  }

  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter(),
    // Sans cette option, les flux SSE ouverts empêchent l'arrêt du process :
    // le service resterait bloqué à chaque redéploiement.
    { forceCloseConnections: true },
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
    if (!process.env.REDIS_HOST) {
      throw new Error(
        'REDIS_HOST est requis pour démarrer hub/events (microservice Redis). ' +
          'Positionner REDIS_HOST (voir .env.example), ou appeler ' +
          'buildApp({ connectRedis: false }) explicitement — réservé aux tests qui ' +
          "n'exercent pas le canal Redis.",
      );
    }

    app.connectMicroservice({
      transport: Transport.REDIS,
      options: {
        host: process.env.REDIS_HOST,
        port: Number(process.env.REDIS_PORT ?? 6379),
        password: process.env.REDIS_PWD,
      },
    });

    await app.startAllMicroservices();
  }

  await app.init();
  return app;
}

async function bootstrap() {
  const app = await buildApp();
  await app.listen(Number(process.env.PORT ?? 1340), '0.0.0.0');
}

if (require.main === module) {
  void bootstrap();
}
