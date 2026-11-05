import 'reflect-metadata';
import { Logger, type Type } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { AppModule } from './app.module';
import { readConfig } from './config';

/** Un corps borné (spec Chopy §5.1) : contexte ≤ 64 parties, historique ≤ 2 tours ; le schéma borne le reste. */
export const BODY_LIMIT = 32 * 1024;

/**
 * `forceCloseConnections` va au constructeur de l'adaptateur, option de
 * Fastify et non de Nest (voir `apps/realtime/src/main.ts`). `abortOnError:
 * false` : une fabrique qui lève (Mongo injoignable) rejette au lieu de
 * terminer le processus hors de `bootstrap`.
 */
export async function buildApp(module: Type = AppModule): Promise<NestFastifyApplication> {
  const app = await NestFactory.create<NestFastifyApplication>(module, new FastifyAdapter({ forceCloseConnections: true, bodyLimit: BODY_LIMIT }), { abortOnError: false });
  app.enableShutdownHooks();
  await app.init();
  return app;
}

export async function bootstrap(module: Type = AppModule): Promise<void> {
  const logger = new Logger('bootstrap');
  try {
    // La configuration se lit avant Nest : une variable absente ne laisse aucune application à moitié construite.
    const { port } = readConfig(process.env);
    const app = await buildApp(module);
    await app.listen(port, '0.0.0.0');
  } catch (error) {
    logger.fatal(`Échec du démarrage d'assistant : ${(error as Error).message}`);
    process.exit(1);
  }
}

if (require.main === module) void bootstrap();
