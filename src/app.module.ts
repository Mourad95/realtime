import { Injectable, Logger, Module, Controller, Get, OnApplicationShutdown } from '@nestjs/common';
import { EventsService } from './events/events.service';
import { EventsController } from './events/events.controller';
import { RedisListenerController } from './events/redis-listener.controller';
import { RejectionStats } from './events/rejection-stats.service';
import { SnapshotClient } from './snapshot/snapshot.client';

@Controller()
class HealthController {
  constructor(private readonly rejections: RejectionStats) {}

  @Get('health')
  health() {
    // rejectedEvents rend visible, sur la même sonde que le reste de la
    // santé du service, un canal Redis dont tous les messages seraient
    // rejetés en boucle (payload malformé, ou incompatibilité de forme —
    // voir redis-payload-shape.spec.ts) — sans ça, /health resterait à 200
    // pendant que le service ne diffuse plus rien (voir RejectionStats et
    // RedisListenerController pour le détail).
    return { status: 'ok', rejectedEvents: this.rejections.snapshot() };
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
  controllers: [HealthController, RedisListenerController, EventsController],
  providers: [ShutdownLogger, EventsService, RejectionStats, SnapshotClient],
})
export class AppModule {}
