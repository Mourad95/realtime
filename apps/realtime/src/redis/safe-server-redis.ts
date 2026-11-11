import { Logger } from '@nestjs/common';
import { ServerRedis } from '@nestjs/microservices';

type RedisOptions = ConstructorParameters<typeof ServerRedis>[0];
interface SubClient {
  on(event: string, handler: (...args: never[]) => unknown): unknown;
  subscribe(...channels: string[]): Promise<unknown>;
  psubscribe(...patterns: string[]): Promise<unknown>;
}

export interface SafeServerRedisHooks {
  /** Appelé à chaque changement de la liste des canaux refusés (vide : tous souscrits). */
  onRefusedChange?: (channels: string[]) => void;
  /** Délai avant de retenter un canal refusé. */
  retryMs?: number;
}

/** Une ACL corrigée se lit à la tentative suivante : 30 s suffisent, sans charger Redis. */
export const SUBSCRIBE_RETRY_MS = 30_000;

/**
 * Nest 11.2.7 (`ServerRedis.bindEvents`) appelle `subClient.subscribe(canal)` sans await ni
 * catch. ioredis 6 rejette la promesse d'une commande en erreur (ex. `NOPERM` : l'ACL Redis
 * n'autorise pas le canal) : sans gestionnaire, c'est un `unhandledRejection` et Node 26 quitte
 * le processus. Et ioredis ne retient pour `autoResubscribe` que les canaux souscrits avec
 * succès (`DataHandler.js`, `condition.subscriber`) : un canal refusé ne serait jamais retenté.
 *
 * `bindEvents` est donc repris ici (même gestionnaire de messages, même calcul du canal) avec
 * une souscription par canal : un refus est journalisé, signalé à `/health`
 * (`onRefusedChange`) et retenté jusqu'au succès ; les autres canaux continuent d'être
 * relayés. Une fois souscrit, le canal suit `autoResubscribe` comme les autres.
 */
export class SafeServerRedis extends ServerRedis {
  private readonly safeLogger = new Logger('SafeServerRedis');
  private readonly refused = new Set<string>();
  private readonly retries = new Set<NodeJS.Timeout>();
  private readonly hooks: SafeServerRedisHooks;

  constructor(options: RedisOptions, hooks: SafeServerRedisHooks = {}) {
    super(options);
    this.hooks = hooks;
  }

  override bindEvents(subClient: SubClient, pubClient: unknown): void {
    subClient.on(this.options?.wildcards ? 'pmessage' : 'message', this.getMessageHandler(pubClient).bind(this));
    for (const [pattern, handler] of this.messageHandlers) {
      this.subscribeChannel(subClient, handler.isEventHandler ? pattern : this.getRequestPattern(pattern));
    }
  }

  override async close(): Promise<void> {
    for (const timer of this.retries) clearTimeout(timer);
    this.retries.clear();
    await super.close();
  }

  private get retryMs(): number {
    return this.hooks.retryMs ?? SUBSCRIBE_RETRY_MS;
  }

  private subscribeChannel(client: SubClient, channel: string): void {
    const pending = this.options?.wildcards ? client.psubscribe(channel) : client.subscribe(channel);
    pending.then(
      () => this.setRefused(channel, false),
      (err: unknown) => {
        const reason = err instanceof Error ? err.message : String(err);
        this.safeLogger.error(`souscription refusée pour ${channel} : ${reason} (nouvel essai dans ${this.retryMs / 1000} s)`);
        this.setRefused(channel, true);
        this.scheduleRetry(client, channel);
      },
    );
  }

  private scheduleRetry(client: SubClient, channel: string): void {
    if (this.isManuallyClosed) return;
    const timer = setTimeout(() => {
      this.retries.delete(timer);
      if (!this.isManuallyClosed) this.subscribeChannel(client, channel);
    }, this.retryMs);
    timer.unref();
    this.retries.add(timer);
  }

  private setRefused(channel: string, refused: boolean): void {
    if (this.refused.has(channel) === refused) return;
    if (refused) this.refused.add(channel);
    else this.refused.delete(channel);
    this.hooks.onRefusedChange?.([...this.refused].sort());
  }
}
