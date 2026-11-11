import type { Db } from 'mongodb';
import { describe, expect, it } from 'vitest';
import { memoryCollection } from '../test/memory-collection';
import { AssistantStore, HOUR_MAX, WRITE_HOUR_MAX } from './store';

function setup() {
  const collections = { assistant_quota: memoryCollection(), assistant_budget: memoryCollection() };
  const db = { collection: (name: keyof typeof collections) => collections[name] } as unknown as Db;
  return { store: new AssistantStore(db), ...collections };
}

const NOW = new Date('2026-11-05T10:15:00Z');

describe('AssistantStore.writeThrottle', () => {
  it('600 écritures de l’historique par heure ; la refusée ne consomme rien et donne l’heure de reprise', async () => {
    expect(WRITE_HOUR_MAX).toBe(600);
    const { store, assistant_quota } = setup();
    for (let index = 0; index < WRITE_HOUR_MAX; index++) expect(await store.writeThrottle('u', NOW)).toBeNull();
    expect(await store.writeThrottle('u', NOW)).toEqual(new Date('2026-11-05T11:00:00Z'));
    expect(assistant_quota.docs.get('u:w:2026-11-05T10')).toMatchObject({ count: WRITE_HOUR_MAX, expiresAt: new Date('2026-11-05T12:15:00Z') });
    expect(await store.writeThrottle('u', new Date('2026-11-05T11:00:00Z'))).toBeNull();
    expect(await store.writeThrottle('autre', NOW)).toBeNull();
  });

  it('les écritures ne prennent rien aux demandes à Chopy, ni l’inverse', async () => {
    const { store } = setup();
    for (let index = 0; index < WRITE_HOUR_MAX; index++) await store.writeThrottle('u', NOW);
    expect(await store.throttle('u', NOW)).toBeNull();
    for (let index = 1; index < HOUR_MAX; index++) await store.throttle('u', NOW);
    expect(await store.throttle('u', NOW)).toMatchObject({ reason: 'quota_hour' });
    expect(await store.writeThrottle('autre', NOW)).toBeNull();
  });
});
