import { Injectable, Logger, Module, Controller, Get, OnApplicationShutdown } from '@nestjs/common';
import { EventsService } from './events/events.service';
import { RedisListenerController } from './events/redis-listener.controller';

@Controller()
class HealthController {
  @Get('health')
  health() {
    return { status: 'ok' };
  }
}

/**
 * Trace l'exécution réelle du hook d'arrêt NestJS (utile en prod pour
 * confirmer dans les logs qu'un redéploiement a bien déclenché un arrêt
 * propre, et sert de sonde observable au test de `src/shutdown.spec.ts`).
 */
@Injectable()
export class ShutdownLogger implements OnApplicationShutdown {
  private readonly logger = new Logger(ShutdownLogger.name);

  onApplicationShutdown(signal?: string) {
    this.logger.log(`Shutdown hook fired (signal=${signal ?? 'app.close()'})`);
  }
}

@Module({
  controllers: [HealthController, RedisListenerController],
  providers: [ShutdownLogger, EventsService],
})
export class AppModule {}
