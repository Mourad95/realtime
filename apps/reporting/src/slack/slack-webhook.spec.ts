import { describe, expect, it, vi } from 'vitest';
import { networkOutcome, postToSlack, responseOutcome, POST_TIMEOUT_MS, type FetchLike } from './slack-webhook';

const URL = 'https://hooks.slack.test/services/T/B/secret';

describe('responseOutcome', () => {
  it.each([
    [200, 'ok', null, { kind: 'sent' }],
    [400, 'invalid_payload', null, { kind: 'rejected', detail: 'HTTP 400 invalid_payload' }],
    [400, 'no_text', null, { kind: 'rejected', detail: 'HTTP 400 no_text' }],
    [400, 'invalid_blocks', null, { kind: 'rejected', detail: 'HTTP 400 invalid_blocks' }],
    [403, 'action_prohibited', null, { kind: 'not_sent', detail: 'HTTP 403 action_prohibited' }],
    [404, 'no_service', null, { kind: 'not_sent', detail: 'HTTP 404 no_service' }],
    [410, 'channel_is_archived', null, { kind: 'not_sent', detail: 'HTTP 410 channel_is_archived' }],
    [429, '', '30', { kind: 'not_sent', detail: 'HTTP 429', retryAfterMs: 30_000 }],
    [429, '', 'demain', { kind: 'not_sent', detail: 'HTTP 429' }],
    [500, 'rollup_error', null, { kind: 'unknown', detail: 'HTTP 500 rollup_error' }],
  ])('HTTP %i %s → issue', (status, body, retryAfter, outcome) => {
    expect(responseOutcome(status, body, retryAfter)).toEqual(outcome);
  });
});

describe('networkOutcome', () => {
  it('connexion refusée : rien n’est parti', () => {
    expect(networkOutcome(new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }))).toEqual({
      kind: 'not_sent',
      detail: 'ECONNREFUSED',
    });
  });

  it('coupure en cours de route : issue inconnue', () => {
    expect(networkOutcome(new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }))).toEqual({
      kind: 'unknown',
      detail: 'ECONNRESET',
    });
  });

  it('délai dépassé : issue inconnue', () => {
    expect(networkOutcome(new DOMException('timeout', 'TimeoutError'))).toEqual({ kind: 'unknown', detail: 'TimeoutError' });
    expect(networkOutcome('boom')).toEqual({ kind: 'unknown', detail: 'Error' });
  });
});

describe('postToSlack', () => {
  it('poste un message Block Kit tel quel, texte de notification compris', async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => new Response('ok', { status: 200 }));
    const message = { text: 'Rapport du 18/10/2026', blocks: [{ type: 'divider' }] };
    expect(await postToSlack(URL, message, fetchImpl)).toEqual({ kind: 'sent' });
    expect(fetchImpl.mock.calls[0][1].body).toBe(JSON.stringify(message));
  });

  it('poste le texte en JSON avec un délai borné', async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => new Response('ok', { status: 200 }));
    expect(await postToSlack(URL, 'bonjour', fetchImpl)).toEqual({ kind: 'sent' });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(URL);
    expect(init).toMatchObject({ method: 'POST', body: '{"text":"bonjour"}', headers: { 'content-type': 'application/json' } });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(POST_TIMEOUT_MS).toBe(10_000);
  });

  it('lit Retry-After d’un 429', async () => {
    const fetchImpl: FetchLike = async () => new Response('', { status: 429, headers: { 'retry-after': '5' } });
    expect(await postToSlack(URL, 'x', fetchImpl)).toEqual({ kind: 'not_sent', detail: 'HTTP 429', retryAfterMs: 5000 });
  });

  it('une erreur réseau ne lève pas et ne cite jamais l’URL', async () => {
    const fetchImpl: FetchLike = async () => {
      throw new TypeError(`fetch failed ${URL}`, { cause: { code: 'ENOTFOUND' } });
    };
    const outcome = await postToSlack(URL, 'x', fetchImpl);
    expect(outcome).toEqual({ kind: 'not_sent', detail: 'ENOTFOUND' });
    expect(JSON.stringify(outcome)).not.toContain('secret');
  });
});
