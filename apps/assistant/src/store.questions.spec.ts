import { describe, expect, it } from 'vitest';
import { storeSetup as setup } from '../test/store-setup';
import { QUESTIONS, quotaKeysOf } from './store';

const NOW = new Date('2026-11-05T10:15:00Z');
const at = (iso: string) => new Date(iso);

describe('questions du guide', () => {
  const RECHARGE = '2026-11-18T09:30:00.000Z';

  it('plafonds par plan', () => {
    expect(QUESTIONS).toEqual({ free: 20, solo: 200, galaxy: 1000, universe: 3000 });
  });

  it('compteur séparé du quota d’édition, remis à zéro avec la période', async () => {
    const { store, assistant_quota } = setup();
    await store.reserve('u', 'free', RECHARGE, NOW);
    expect(await store.questions('u', 'free', RECHARGE, NOW)).toEqual({ limit: 20, used: 0, renewsAt: RECHARGE });
    expect(await store.askQuestion('u', 'free', RECHARGE, NOW)).toEqual({ limit: 20, used: 1, renewsAt: RECHARGE });
    expect(await store.quota('u', 'free', RECHARGE, NOW)).toMatchObject({ used: 1 });
    expect(assistant_quota.docs.get(`u:q:${RECHARGE}`)).toMatchObject({ count: 1, lastAt: NOW });
    expect(await store.questions('u', 'free', '2026-12-18T09:30:00.000Z', at('2026-11-18T09:31:00Z'))).toMatchObject({ used: 0 });
  });

  it('épuisé : refus atomique, le compteur ne dépasse pas la limite', async () => {
    const { store } = setup();
    for (let i = 0; i < QUESTIONS.free; i += 1) expect(await store.askQuestion('u', 'free', null, NOW)).not.toBeNull();
    expect(await store.askQuestion('u', 'free', null, NOW)).toBeNull();
    expect(await store.questions('u', 'free', null, NOW)).toMatchObject({ used: 20, limit: 20 });
  });

  it('rendre une question libère la place, sans passer sous zéro', async () => {
    const { store } = setup();
    await store.askQuestion('u', 'solo', null, NOW);
    await store.releaseQuestion('u', null, NOW);
    await store.releaseQuestion('u', null, NOW);
    expect(await store.questions('u', 'solo', null, NOW)).toMatchObject({ used: 0 });
  });

  it('la clé du compteur est couverte par la purge du compte (préfixe userId:)', async () => {
    const { store, assistant_quota } = setup();
    await store.askQuestion('u', 'free', null, NOW);
    const keys = [...assistant_quota.docs.keys()];
    expect(keys).toHaveLength(1);
    expect(quotaKeysOf('u').test(keys[0]!)).toBe(true);
  });
});
