import { describe, expect, it } from 'vitest';
import { scoreEdit } from './service';
import { body, deps } from '../test/service-deps';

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
});
