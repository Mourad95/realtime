import { Logger } from '@nestjs/common';
import { ServerRedis } from '@nestjs/microservices';

/**
 * Nest 11.2.7 (`ServerRedis.bindEvents`) appelle `subClient.subscribe(canal)`
 * sans await ni catch. ioredis 6 rejette la promesse d'une commande en erreur
 * (ex. `NOPERM` : l'ACL Redis n'autorise pas le canal) : sans gestionnaire,
 * c'est un `unhandledRejection` et Node 26 quitte le processus. On attache ici
 * un catch ciblé qui journalise le canal refusé, sans toucher à la règle
 * globale de Node : les autres canaux continuent d'être relayés.
 */
export class SafeServerRedis extends ServerRedis {
  private readonly safeLogger = new Logger('SafeServerRedis');

  override createRedisClient() {
    const client = super.createRedisClient();
    for (const method of ['subscribe', 'psubscribe'] as const) {
      const original = client[method].bind(client) as (...channels: string[]) => Promise<unknown>;
      (client as unknown as Record<string, unknown>)[method] = (...channels: string[]) => {
        const pending = original(...channels);
        pending.catch((err: unknown) => {
          const reason = err instanceof Error ? err.message : String(err);
          this.safeLogger.error(`${method} refusé pour ${channels.join(', ')} : ${reason}`);
        });
        return pending;
      };
    }
    return client;
  }
}
