import type { PostOutcome } from './slack-webhook';

/** Une même alerte ne repart pas avant ce délai tant que sa cause dure. */
export const ALERT_REPEAT_MS = 60 * 60 * 1000;

export interface AlertLog {
  error(message: string): void;
}

/**
 * Alertes d'exploitation (`SLACK_WEBHOOK_URL_ERROR`). Une cause qui dure
 * (Slack injoignable pendant une heure) donne une alerte par heure, pas une
 * par tentative ; `clear` la réarme dès qu'elle cesse.
 */
export class Alerter {
  private readonly lastSent = new Map<string, number>();

  constructor(
    private readonly post: (text: string) => Promise<PostOutcome>,
    private readonly prefix: string,
    private readonly log: AlertLog,
    private readonly now: () => number = Date.now,
  ) {}

  async raise(key: string, title: string, lines: readonly string[] = []): Promise<void> {
    const last = this.lastSent.get(key);
    if (last !== undefined && this.now() - last < ALERT_REPEAT_MS) return;
    this.lastSent.set(key, this.now());
    const outcome = await this.post([`${this.prefix}🚨 *${title}*`, ...lines].join('\n'));
    if (outcome.kind !== 'sent') this.log.error(`alerte non envoyée (${outcome.detail}) : ${title}`);
  }

  clear(key: string): void {
    this.lastSent.delete(key);
  }
}
