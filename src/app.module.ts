import { Injectable, Logger, Module, Controller, Get, Res, OnApplicationShutdown } from '@nestjs/common';
import { EventsService } from './events/events.service';
import { EventsController } from './events/events.controller';
import { RedisListenerController } from './events/redis-listener.controller';
import { RejectionStats } from './events/rejection-stats.service';
import { SnapshotClient } from './snapshot/snapshot.client';
import { RedisHealthService } from './redis/redis-health.service';

// Structural, pas `import type { FastifyReply } from 'fastify'` : même
// convention que RequestWithCookieHeader (events.controller.ts) — `fastify`
// n'est qu'une dépendance TRANSITIVE de `@nestjs/platform-fastify` sous
// l'isolation stricte de pnpm, absente de node_modules à la racine.
interface ReplyLike {
  code(statusCode: number): unknown;
}

@Controller()
class HealthController {
  constructor(
    private readonly rejections: RejectionStats,
    private readonly redisHealth: RedisHealthService,
  ) {}

  @Get('health')
  health(@Res({ passthrough: true }) reply: ReplyLike) {
    // C2 (revue finale de branche) : « /health à 200 inconditionnel » était
    // précisément le mode de panne visé — un service qui répond "ok" alors
    // qu'il ne peut plus recevoir aucun événement (Redis injoignable) est
    // indétectable en prod. `redisHealth.healthy` reflète le VRAI statut du
    // transport (main.ts, RedisHealthService), pas un ping séparé. Code HTTP
    // 503 (pas seulement `status` dans le corps) pour rester actionnable par
    // les sondes qui ne lisent QUE le code (Docker HEALTHCHECK -f, load
    // balancer) — cf. redis-health.service.spec.ts pour le contrefactuel.
    const redis = this.redisHealth.snapshot();
    if (!redis.healthy) {
      reply.code(503);
    }

    // rejectedEvents rend visible, sur la même sonde, un canal Redis
    // TECHNIQUEMENT connecté mais dont tous les messages seraient rejetés en
    // boucle (payload malformé, incompatibilité de forme — voir
    // redis-payload-shape.spec.ts) : un mode de panne distinct de la
    // connectivité, que `redis.healthy` seul ne couvrirait pas.
    return { status: redis.healthy ? 'ok' : 'degraded', redis, rejectedEvents: this.rejections.snapshot() };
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
  providers: [ShutdownLogger, EventsService, RejectionStats, SnapshotClient, RedisHealthService],
})
export class AppModule {}
