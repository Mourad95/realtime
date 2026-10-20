import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

// Contexte d'application sans serveur HTTP : le service ne fait que lire le
// journal et poster vers Slack. `enableShutdownHooks` fait passer SIGTERM
// (`docker stop`) par l'arrêt propre du fil.
async function bootstrap(): Promise<void> {
  const logger = new Logger('bootstrap');
  try {
    const app = await NestFactory.createApplicationContext(AppModule);
    app.enableShutdownHooks();
  } catch (error) {
    logger.fatal(`Échec du démarrage de reporting : ${(error as Error).message}`);
    process.exit(1);
  }
}

void bootstrap();
