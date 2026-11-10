import type { OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { HALT_DELAY_MS, runFeedTick, settleInterrupted, type FeedDeps } from './feed-run';

/** Délai entre deux lectures du journal quand rien n'arrête le fil. */
export const POLL_MS = 5_000;
/** Battement pendant une attente : bien sous `HEARTBEAT_MAX_AGE_MS`, quelle que soit la durée de l'attente (Retry-After de Slack inclus). */
export const KEEPALIVE_MS = 60_000;

export interface FeedLog {
  error(message: string): void;
}

/**
 * La boucle du fil. Un passage à la fois ; l'arrêt attend la fin du message
 * en cours, avant que `MongoLifecycle` ne ferme la connexion
 * (`onModuleDestroy` précède `onApplicationShutdown`).
 */
export class FeedService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly stopping = new AbortController();
  private timer: NodeJS.Timeout | undefined;
  private keepalive: NodeJS.Timeout | undefined;
  private readonly deps: FeedDeps;
  private current: Promise<void> = Promise.resolve();

  constructor(
    deps: FeedDeps,
    private readonly log: FeedLog,
    /**
     * Le battement du HEALTHCHECK : au démarrage, à la fin de chaque passage,
     * après chaque fait traité, et toutes les `KEEPALIVE_MS` pendant une
     * attente. Une opération bloquée (Mongo, Slack) ne bat pas et se voit.
     */
    private readonly beat: () => Promise<void>,
  ) {
    this.deps = { ...deps, progress: () => this.pulse() };
  }

  async onApplicationBootstrap(): Promise<void> {
    await this.pulse();
    await settleInterrupted(this.deps.store, this.deps.alerts);
    this.schedule(0);
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping.abort();
    clearTimeout(this.timer);
    clearInterval(this.keepalive);
    await this.current;
  }

  private schedule(delayMs: number): void {
    if (this.stopping.signal.aborted) return;
    clearInterval(this.keepalive);
    this.keepalive = setInterval(() => void this.pulse(), KEEPALIVE_MS);
    this.timer = setTimeout(() => {
      clearInterval(this.keepalive);
      this.current = this.tick();
    }, delayMs);
  }

  /** Un battement manqué ne doit ni arrêter le fil ni compter comme un passage en échec. */
  private async pulse(): Promise<void> {
    try {
      await this.beat();
    } catch (error) {
      this.log.error(`battement en échec : ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async tick(): Promise<void> {
    let next = HALT_DELAY_MS;
    try {
      next = await this.pass();
    } finally {
      await this.pulse();
      this.schedule(next);
    }
  }

  /** Rend le délai avant le passage suivant ; ne rejette pas, même si l'alerte échoue. */
  private async pass(): Promise<number> {
    let next = POLL_MS;
    try {
      const result = await runFeedTick(this.deps, this.stopping.signal);
      if (result.kind === 'halted') next = result.retryInMs;
      this.deps.alerts.clear('feed:error');
    } catch (error) {
      next = HALT_DELAY_MS;
      const name = error instanceof Error ? error.name : 'Error';
      this.log.error(`passage du fil en échec : ${error instanceof Error ? error.message : String(error)}`);
      // Le nom seul dans Slack : un message d'erreur Mongo peut citer l'hôte du cluster.
      await this.deps.alerts
        .raise('feed:error', 'Fil : passage en échec, nouvel essai dans une minute', [`${name} — détail dans les journaux du conteneur`])
        .catch((raiseError: unknown) => this.log.error(`alerte non postée : ${raiseError instanceof Error ? raiseError.message : String(raiseError)}`));
    }
    return next;
  }
}
