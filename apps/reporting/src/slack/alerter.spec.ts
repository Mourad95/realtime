import { describe, expect, it, vi } from 'vitest';
import { ALERT_REPEAT_MS, Alerter } from './alerter';
import type { PostOutcome } from './slack-webhook';

function setup(outcome: PostOutcome = { kind: 'sent' }) {
  let now = 0;
  const post = vi.fn<(text: string) => Promise<PostOutcome>>(async () => outcome);
  const log = { error: vi.fn<(message: string) => void>() };
  const alerter = new Alerter(post, '[PREPROD] ', log, () => now);
  return { post, log, alerter, advance: (ms: number) => (now += ms) };
}

describe('Alerter', () => {
  it('poste titre et lignes avec le préfixe d’environnement', async () => {
    const { post, alerter } = setup();
    await alerter.raise('k', 'Titre', ['l1', 'l2']);
    expect(post).toHaveBeenCalledWith('[PREPROD] 🚨 *Titre*\nl1\nl2');
  });

  it('une cause qui dure donne une alerte par heure', async () => {
    const { post, alerter, advance } = setup();
    await alerter.raise('k', 'Titre');
    advance(ALERT_REPEAT_MS - 1);
    await alerter.raise('k', 'Titre');
    expect(post).toHaveBeenCalledTimes(1);
    advance(1);
    await alerter.raise('k', 'Titre');
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('clear réarme l’alerte, sans toucher aux autres clés', async () => {
    const { post, alerter } = setup();
    await alerter.raise('a', 'A');
    await alerter.raise('b', 'B');
    alerter.clear('a');
    await alerter.raise('a', 'A');
    await alerter.raise('b', 'B');
    expect(post).toHaveBeenCalledTimes(3);
  });

  it('journalise une alerte qui ne part pas', async () => {
    const { log, alerter } = setup({ kind: 'not_sent', detail: 'HTTP 404 no_service' });
    await alerter.raise('k', 'Titre');
    expect(log.error).toHaveBeenCalledWith('alerte non envoyée (HTTP 404 no_service) : Titre');
  });
});
