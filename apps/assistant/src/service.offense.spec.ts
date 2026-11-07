import { describe, expect, it } from 'vitest';
import { scoreEdit } from './service';
import { body, deps, NOW, usage } from '../test/service-deps';

describe('scoreEdit : récidive', () => {
  it('compte bloqué pour récidive : 429 abuse avant le plafond, la réservation et le modèle', async () => {
    const { all, store, complete } = deps();
    store.blocked.mockResolvedValue({ reason: 'abuse', resetsAt: new Date('2026-11-05T11:00:00Z') });
    expect(await scoreEdit(all, body(), 'c')).toEqual({ status: 429, body: { error: 'rate_limited', reason: 'abuse', resetsAt: '2026-11-05T11:00:00.000Z' } });
    expect(store.blocked).toHaveBeenCalledWith('u1', NOW);
    expect(store.spent).not.toHaveBeenCalled();
    expect(store.reserve).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
  });

  it('récidive : seuls les refus hors sujet comptent, refus du modèle compris ; au seuil, une alerte', async () => {
    const offTopic = deps({ calls: [{ name: 'refuse', input: { params: { reason: 'out_of_scope' } } }] });
    offTopic.store.offend.mockResolvedValue(new Date('2026-11-05T11:00:00Z'));
    expect((await scoreEdit(offTopic.all, body(), 'c')).status).toBe(200);
    expect(offTopic.store.offend).toHaveBeenCalledWith('u1', NOW);
    expect(offTopic.all.alert).toHaveBeenCalledWith(expect.stringContaining("utilisateur u1 bloqué jusqu'à 2026-11-05T11:00:00.000Z après 5 refus hors sujet"));

    const refusal = deps();
    refusal.complete.mockResolvedValueOnce({ calls: [], usage, refusal: null });
    await scoreEdit(refusal.all, body(), 'c');
    expect(refusal.store.offend).toHaveBeenCalledTimes(1);
    expect(refusal.all.alert).not.toHaveBeenCalled();

    for (const calls of [[{ name: 'refuse', input: { params: { reason: 'unsupported' } } }], [{ name: 'clarify', input: { params: { missing: 'which_part' } } }], undefined]) {
      const other = deps(calls ? { calls } : {});
      await scoreEdit(other.all, body(), 'c');
      expect(other.store.offend).not.toHaveBeenCalled();
    }
  });

  it('un refus qui ne se compte pas laisse une trace, la réponse part', async () => {
    const { all, store } = deps({ calls: [{ name: 'refuse', input: { params: { reason: 'out_of_scope' } } }] });
    const mongo = new Error('mongo');
    store.offend.mockRejectedValue(mongo);
    expect((await scoreEdit(all, body(), 'c')).status).toBe(200);
    expect(all.logFailure).toHaveBeenCalledWith('refus non compté, utilisateur u1', mongo);
  });

  it('une alerte de blocage en échec ne retient ni ne casse la réponse', async () => {
    const { all, store } = deps({ calls: [{ name: 'refuse', input: { params: { reason: 'out_of_scope' } } }], alert: async () => Promise.reject(new Error('slack')) });
    store.offend.mockResolvedValue(new Date('2026-11-05T11:00:00Z'));
    expect((await scoreEdit(all, body(), 'c')).status).toBe(200);
    expect(all.logFailure).not.toHaveBeenCalled();
  });
});
