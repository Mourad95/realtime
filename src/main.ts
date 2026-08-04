import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Transport } from '@nestjs/microservices';
import { AppModule } from './app.module';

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
 * démarrer d'écoute réseau HTTP — utilisé tel quel par les tests
 * (`app.inject(...)`) et par `bootstrap()` en production.
 */
export async function buildApp(options: BuildAppOptions = {}): Promise<NestFastifyApplication> {
  const { connectRedis = true } = options;

  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter(),
    // Sans cette option, les flux SSE ouverts empêchent l'arrêt du process :
    // le service resterait bloqué à chaque redéploiement.
    { forceCloseConnections: true },
  );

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
