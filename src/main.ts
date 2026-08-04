import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Transport } from '@nestjs/microservices';
import { AppModule } from './app.module';

/**
 * Construit l'application NestJS (HTTP Fastify + microservice Redis) sans
 * démarrer d'écoute réseau HTTP — utilisé tel quel par les tests
 * (`app.inject(...)`) et par `bootstrap()` en production.
 */
export async function buildApp(): Promise<NestFastifyApplication> {
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter(),
    // Sans cette option, les flux SSE ouverts empêchent l'arrêt du process :
    // le service resterait bloqué à chaque redéploiement.
    { forceCloseConnections: true },
  );

  // Le microservice Redis n'est connecté (et démarré) que si un hôte est
  // configuré. Ça permet à `buildApp()` de rester utilisable hors ligne (CI,
  // tests, environnement de dev sans Redis) sans dépendre d'un serveur Redis
  // joignable : `startAllMicroservices()` échouerait/attendrait sinon.
  if (process.env.REDIS_HOST) {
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
