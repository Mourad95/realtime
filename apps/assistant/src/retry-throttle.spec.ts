import { describe, expect, it } from 'vitest';
import { scoreEdit } from './service';
import { body, deps, REQUEST_ID } from '../test/service-deps';

/**
 * Le débit (`store.ts`, `HOUR_MAX`, `DAY_MAX`) compte les demandes, pas les appels au modèle : un message coûte jusqu'à
 * quatre appels (place créée, lecture des notes, correction), et 30 appels l'heure tenaient en 8 à 15 messages
 * (recette préprod du 2026-11-10).
 */
describe('débit par demande', () => {
  it('le nouvel essai d’une demande retenue ne prend pas de débit : la demande l’a déjà pris', async () => {
    const { all, store, complete } = deps();
    store.claimRetry.mockResolvedValue(true);
    store.throttle.mockResolvedValue({ reason: 'quota_hour', resetsAt: new Date('2026-11-05T11:00:00Z') });
    const retry = { commands: [{ command: 'set_tempo' }], error: 'invalid_params' };
    expect((await scoreEdit(all, body({ retry }), 'c')).status).toBe(200);
    expect(store.throttle).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledTimes(1);
    store.claimRetry.mockResolvedValue(false);
    expect((await scoreEdit(all, body({ retry }), 'c')).status).toBe(429);
    expect(store.throttle).toHaveBeenCalledTimes(1);
  });

  it('un nouvel essai qui ne modifie rien prend un débit pour rendre son droit : rendu sans compter, il repartirait sans fin', async () => {
    const refuse = [{ name: 'refuse', input: { params: { reason: 'unsupported' } } }];
    const retry = { commands: [{ command: 'set_tempo' }], error: 'invalid_params' };
    const open = deps({ calls: refuse });
    open.store.claimRetry.mockResolvedValue(true);
    expect((await scoreEdit(open.all, body({ retry }), 'c')).status).toBe(200);
    expect(open.store.throttle).toHaveBeenCalledTimes(1);
    expect(open.store.releaseRetry).toHaveBeenCalledWith('u1', REQUEST_ID);
    const full = deps({ calls: refuse });
    full.store.claimRetry.mockResolvedValue(true);
    full.store.throttle.mockResolvedValue({ reason: 'quota_hour', resetsAt: new Date('2026-11-05T11:00:00Z') });
    expect((await scoreEdit(full.all, body({ retry }), 'c')).status).toBe(200);
    expect(full.store.releaseRetry).not.toHaveBeenCalled();
  });
});

/** Le plafond des nouveaux essais (`store.ts`, `RETRIES_MAX`) appartient au service : le front n'en garde pas de copie. */
describe('relance de trop', () => {
  it.each([
    ['sans tranches', 'invalid_params'],
    ['par tranches', 'notes_added_for_these_bars_only_write_them'],
  ])('%s, la relance de trop se refuse sans place, sans modèle, sans débit, et se journalise', async (_, error) => {
    const { all, store, complete, journal } = deps();
    store.claimRetry.mockResolvedValue(false);
    store.retained.mockResolvedValue(true);
    const retry = { commands: [{ command: 'set_tempo' }], error };
    expect(await scoreEdit(all, body({ retry }), 'c')).toEqual({ status: 409, body: { error: 'retries_exhausted' } });
    expect(store.retained).toHaveBeenCalledWith('u1', { requestId: REQUEST_ID, request: 'tempo 90' });
    for (const spent of [store.reserve, store.throttle, store.remember, store.spend, store.settle]) expect(spent).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(journal.recordBlocked).toHaveBeenCalledWith(expect.objectContaining({ result: 'blocked', code: 'retries_exhausted' }));
  });

  it('une relance qui n’est pas celle d’une demande retenue prend la place d’une nouvelle demande ; sans relance, rien n’est lu', async () => {
    const { all, store, complete } = deps();
    const retry = { commands: [{ command: 'set_tempo' }], error: 'invalid_params' };
    expect((await scoreEdit(all, body({ retry }), 'c')).status).toBe(200);
    expect(store.reserve).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledTimes(1);
    await scoreEdit(all, body(), 'c');
    expect(store.retained).toHaveBeenCalledTimes(1);
  });
});
