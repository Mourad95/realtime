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
  /** Délai avant de retenter une souscription en échec. */
  retryMs?: number;
}

/** Une ACL corrigée se lit à la tentative suivante : 30 s suffisent, sans charger Redis. */
export const SUBSCRIBE_RETRY_MS = 30_000;

const isAclRefusal = (reason: string): boolean => reason.startsWith('NOPERM');

/**
 * Nest 11.2.7 (`ServerRedis.bindEvents`) appelle `subClient.subscribe(canal)` sans await ni
 * catch. ioredis 6 rejette la promesse d'une commande en erreur (ex. `NOPERM` : l'ACL Redis
 * n'autorise pas le canal) : sans gestionnaire, c'est un `unhandledRejection` et Node 26 quitte
 * le processus. La resouscription automatique d'ioredis après une reconnexion a le même défaut
 * (`built/redis/event_handler.js`, `self.subscribe(subscribeChannels)` sans catch, tous les
 * canaux en une commande), et elle ne retient que les canaux souscrits avec succès.
 *
 * `autoResubscribe` est donc coupé, et `bindEvents` repris ici (même gestionnaire de messages,
 * même calcul du canal) avec une souscription par canal, rejouée à chaque `ready` qui suit une
 * reconnexion. Un échec est journalisé une fois par épisode et retenté jusqu'au succès ; un refus
 * d'ACL est en plus signalé à `/health` (`onRefusedChange`). Les autres canaux restent relayés.
 * Après `end` (reconnexions épuisées, Nest passe en `disconnected`), plus aucune tentative.
 */
export class SafeServerRedis extends ServerRedis {
  private readonly safeLogger = new Logger('SafeServerRedis');
  private readonly refused = new Set<string>();
  private readonly failing = new Set<string>();
  private readonly retries = new Map<string, NodeJS.Timeout>();
  private readonly hooks: SafeServerRedisHooks;
  private channels: string[] = [];
  private ended = false;

  constructor(options: RedisOptions, hooks: SafeServerRedisHooks = {}) {
    super({ ...options, autoResubscribe: false });
    this.hooks = hooks;
  }

  override bindEvents(subClient: SubClient, pubClient: unknown): void {
    subClient.on(this.options?.wildcards ? 'pmessage' : 'message', this.getMessageHandler(pubClient).bind(this));
    this.channels = [...this.messageHandlers].map(([pattern, handler]) =>
      handler.isEventHandler ? pattern : this.getRequestPattern(pattern),
    );
    // Le premier `ready` précède `bindEvents` (ServerRedis.start attend connect()) : celui-ci
    // ne se déclenche qu'après une reconnexion, où Redis a oublié toutes les souscriptions.
    subClient.on('ready', () => {
      this.ended = false;
      this.subscribeAll(subClient);
    });
    subClient.on('end', () => {
      this.ended = true;
      this.clearRetries();
    });
    this.subscribeAll(subClient);
  }

  override async close(): Promise<void> {
    this.clearRetries();
    await super.close();
  }

  private get retryMs(): number {
    return this.hooks.retryMs ?? SUBSCRIBE_RETRY_MS;
  }

  private get stopped(): boolean {
    return this.isManuallyClosed || this.ended;
  }

  private subscribeAll(client: SubClient): void {
    this.clearRetries();
    for (const channel of this.channels) this.subscribeChannel(client, channel);
  }

  private clearRetries(): void {
    for (const timer of this.retries.values()) clearTimeout(timer);
    this.retries.clear();
  }

  private subscribeChannel(client: SubClient, channel: string): void {
    const pending = this.options?.wildcards ? client.psubscribe(channel) : client.subscribe(channel);
    pending.then(
      () => this.onSubscribed(channel),
      (err: unknown) => this.onFailed(client, channel, err instanceof Error ? err.message : String(err)),
    );
  }

  private onSubscribed(channel: string): void {
    if (this.failing.delete(channel)) this.safeLogger.log(`souscription rétablie pour ${channel}`);
    this.setRefused(channel, false);
  }

  private onFailed(client: SubClient, channel: string, reason: string): void {
    if (this.stopped) return;
    const message = `souscription en échec pour ${channel} : ${reason} (nouvel essai toutes les ${this.retryMs / 1000} s)`;
    if (this.failing.has(channel)) this.safeLogger.debug(message);
    else this.safeLogger.error(message);
    this.failing.add(channel);
    this.setRefused(channel, isAclRefusal(reason));
    this.scheduleRetry(client, channel);
  }

  private scheduleRetry(client: SubClient, channel: string): void {
    clearTimeout(this.retries.get(channel));
    const timer = setTimeout(() => {
      this.retries.delete(channel);
      if (!this.stopped) this.subscribeChannel(client, channel);
    }, this.retryMs);
    timer.unref();
    this.retries.set(channel, timer);
  }

  private setRefused(channel: string, refused: boolean): void {
    if (this.refused.has(channel) === refused) return;
    if (refused) this.refused.add(channel);
    else this.refused.delete(channel);
    this.hooks.onRefusedChange?.([...this.refused].sort());
  }
}
