import { describe, expect, it } from 'vitest';
import { parseFeedFact } from './feed-fact';

const AT = new Date('2026-10-19T10:00:00Z');
const base = { _id: 'e1', occurredAt: AT, recordedAt: AT, source: 'stripe', relay: 'queue', publishedAt: null };
const userId = '0123456789abcdef01234567';

describe('parseFeedFact', () => {
  it('accepte un fait du producteur et ignore les champs en plus', () => {
    const parsed = parseFeedFact({
      ...base,
      type: 'subscription.started',
      payload: { userId, language: 'FR', subscriptionId: 'sub_1', origin: 'checkout', offerType: 'galaxy', extra: 1 },
    });
    expect(parsed?.type).toBe('subscription.started');
    expect(parsed?.payload).not.toHaveProperty('extra');
  });

  it.each([
    ['type hors fil', { type: 'payment.succeeded', payload: { userId, language: 'FR' } }],
    ['userId hors forme', { type: 'account.signed_up', payload: { userId: 'u1', language: 'FR' } }],
    ['langue en minuscules', { type: 'account.signed_up', payload: { userId, language: 'fr' } }],
    ['offre inconnue', { type: 'subscription.started', payload: { userId, language: 'FR', offerType: 'gold' } }],
    ['fin sans raison', { type: 'subscription.ended', payload: { userId, language: 'FR', offerType: 'solo' } }],
    ['plateforme inconnue', { type: 'app.first_used', payload: { userId, language: 'FR', app: 'X', platform: 'tv' } }],
    ['date en texte', { type: 'account.signed_up', occurredAt: '2026-10-19', payload: { userId, language: 'FR' } }],
  ])('écarte un fait hors contrat : %s', (_name, fields) => {
    expect(parseFeedFact({ ...base, ...fields })).toBeNull();
  });
});
