import 'reflect-metadata';
import { Logger, type Type } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { AppModule } from './app.module';
import { readConfig } from './config';

/**
 * Un corps borné (spec Chopy §5.1) : contexte ≤ 64 parties, mémoire commune ≤ 6 entrées et `MEMORY_BYTES` (72 Kio).
 * Au plus long, une relance d'écriture porte les notes lues au plafond (`NOTES_MAX`, `NOTES_ENTRIES`) et l'écriture
 * refusée, jusqu'à `MAX_TOKENS` jetons de sortie ; la mémoire pleine et le contexte aux bornes du schéma (64 parties aux
 * noms de 200 caractères de trois octets) s'y ajoutent (`main.spec.ts`, `largestBody`).
 */
export const BODY_LIMIT = 256 * 1024;

/** Ce qu'il faut de l'instance Fastify : le paquet n'est pas une dépendance directe de l'app. */
interface Hookable {
  addHook(name: 'preClose', hook: () => Promise<void>): unknown;
  addHook(name: 'onSend', hook: (request: unknown, reply: { header(name: string, value: string): unknown }) => Promise<void>): unknown;
}

/**
 * Sans `forceCloseConnections`, `close()` attend que chaque connexion se libère. Une demande en
 * vol sur une connexion keep-alive (nginx) la rend inactive, mais ouverte 72 s (`keepAliveTimeout`
 * de Fastify) : l'arrêt dépasserait les 60 s du compose. Fastify ne pose `Connection: close` que
 * sur les requêtes arrivées après l'arrêt ; on le pose aussi sur la réponse de celles en vol.
 */
function closeKeepAliveAfterShutdown(fastify: Hookable): void {
  let closing = false;
  fastify.addHook('preClose', async () => {
    closing = true;
  });
  fastify.addHook('onSend', async (_request, reply) => {
    if (closing) reply.header('connection', 'close');
  });
}

/**
 * Pas de `forceCloseConnections`, contrairement à realtime (`apps/realtime/src/main.ts`),
 * qui n'y recourt que pour ses flux SSE, jamais finis : ici, il couperait au SIGTERM
 * l'appel au modèle en vol (`DEADLINE_MS`, 30 s, ou `WRITE_DEADLINE_MS`, 52 s, pour une relance
 * d'écriture), alors que `deploy/docker-compose.yml` laisse 60 s pour l'achever. Les connexions en vol se ferment à la fin de leur réponse (`closeKeepAliveAfterShutdown`).
 * `bodyLimit` va au constructeur de l'adaptateur, option de Fastify et non de Nest.
 * `abortOnError: false` : une fabrique qui lève (Mongo injoignable) rejette au lieu de
 * terminer le processus hors de `bootstrap`.
 */
export async function buildApp(module: Type = AppModule): Promise<NestFastifyApplication> {
  const app = await NestFactory.create<NestFastifyApplication>(module, new FastifyAdapter({ bodyLimit: BODY_LIMIT }), { abortOnError: false });
  app.enableShutdownHooks();
  closeKeepAliveAfterShutdown(app.getHttpAdapter().getInstance() as Hookable);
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
