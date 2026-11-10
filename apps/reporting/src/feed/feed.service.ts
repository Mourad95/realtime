import type { OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { HALT_DELAY_MS, runFeedTick, settleInterrupted, type FeedDeps } from './feed-run';

/** Délai entre deux lectures du journal quand rien n'arrête le fil. */
export const POLL_MS = 5_000;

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
  private current: Promise<void> = Promise.resolve();

  constructor(
    private readonly deps: FeedDeps,
    private readonly log: FeedLog,
    /** Appelé à la fin de chaque passage, réussi ou non : le battement du HEALTHCHECK. */
    private readonly beat: () => Promise<void> = async () => {},
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await settleInterrupted(this.deps.store, this.deps.alerts);
    this.schedule(0);
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping.abort();
    clearTimeout(this.timer);
    await this.current;
  }

  private schedule(delayMs: number): void {
    if (this.stopping.signal.aborted) return;
    this.timer = setTimeout(() => {
      this.current = this.tick();
    }, delayMs);
  }

  private async tick(): Promise<void> {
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
      await this.deps.alerts.raise('feed:error', 'Fil : passage en échec, nouvel essai dans une minute', [
        `${name} — détail dans les journaux du conteneur`,
      ]);
    }
    await this.beat();
    this.schedule(next);
  }
}
