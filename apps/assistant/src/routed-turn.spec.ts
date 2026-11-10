import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { scoreAnalyze } from './analysis/analyze';
import { scoreEdit } from './service';
import { body, deps, NOW, REQUEST_ID, usage } from '../test/service-deps';

/**
 * Un tour aiguillé (`POST /assistant/route`, spec 2026-11-10-chopy-analyse-musicale §4.6) : l'aiguilleur a pris le
 * débit du message, la première demande de chaque capacité sous son `turnId` ne le reprend pas ; le premier refus
 * hors sujet de l'Édition ne compte pas, l'Analyse reprend la demande.
 */
const TURN_ID = '7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
const OFF_TOPIC = [{ name: 'refuse', input: { params: { reason: 'out_of_scope' } } }];
const SCORE = (JSON.parse(readFileSync(join(__dirname, '../test/fixtures/context/golden.json'), 'utf8')) as { data: unknown }[])[0]!.data;
const question = { surface: 'score', context: SCORE, requestId: REQUEST_ID, turnId: TURN_ID, question: 'Quelle est la tonalité ?' };

describe('tour aiguillé', () => {
  it('l’Édition sous un tour aiguillé : le débit passe une fois, le journal garde le tour', async () => {
    const { all, store, journal } = deps();
    store.passTurn.mockResolvedValue(true);
    expect((await scoreEdit(all, body({ turnId: TURN_ID }), 'c')).status).toBe(200);
    expect(store.passTurn).toHaveBeenCalledWith('u1', TURN_ID, 'score.edit', NOW);
    expect(store.throttle).not.toHaveBeenCalled();
    expect(store.reserve).toHaveBeenCalled();
    expect(journal.record).toHaveBeenCalledWith(expect.objectContaining({ turnId: TURN_ID }));
  });

  it('un tour déjà passé, expiré ou inconnu reprend le débit', async () => {
    const { all, store } = deps();
    store.throttle.mockResolvedValue({ reason: 'quota_hour', resetsAt: new Date('2026-11-05T11:00:00Z') });
    expect(await scoreEdit(all, body({ turnId: TURN_ID }), 'c')).toMatchObject({ status: 429, body: { reason: 'quota_hour' } });
    expect(store.throttle).toHaveBeenCalledWith('u1', NOW);
    expect(store.releaseSlot).toHaveBeenCalled();
  });

  it('sans tour : l’Édition d’avant l’aiguilleur, ni passage ni pardon, rien de plus au journal', async () => {
    const { all, store, journal } = deps({ calls: OFF_TOPIC });
    await scoreEdit(all, body(), 'c');
    expect(store.passTurn).not.toHaveBeenCalled();
    expect(store.throttle).toHaveBeenCalled();
    expect(store.forgive).not.toHaveBeenCalled();
    expect(store.offend).toHaveBeenCalledWith('u1', NOW);
    expect(journal.record.mock.calls[0]![0]).not.toHaveProperty('turnId');
  });

  it('un turnId mal formé refuse le corps, avant l’identité', async () => {
    const { all } = deps();
    expect(await scoreEdit(all, body({ turnId: 'pas-un-uuid' }), 'c')).toEqual({ status: 400, body: { error: 'invalid_body' } });
    expect(all.identify).not.toHaveBeenCalled();
  });

  it('le premier refus hors sujet de l’Édition sous un tour aiguillé se pardonne ; le suivant compte', async () => {
    const { all, store } = deps({ calls: OFF_TOPIC });
    store.forgive.mockResolvedValueOnce(true);
    await scoreEdit(all, body({ turnId: TURN_ID }), 'c');
    expect(store.forgive).toHaveBeenCalledWith('u1', TURN_ID, NOW);
    expect(store.offend).not.toHaveBeenCalled();
    await scoreEdit(all, body({ turnId: TURN_ID }), 'c');
    expect(store.offend).toHaveBeenCalledWith('u1', NOW);
  });

  it('un pardon qui échoue en base se trace, la réponse part', async () => {
    const { all, store } = deps({ calls: OFF_TOPIC });
    const mongo = new Error('mongo');
    store.forgive.mockRejectedValue(mongo);
    expect((await scoreEdit(all, body({ turnId: TURN_ID }), 'c')).status).toBe(200);
    expect(all.logFailure).toHaveBeenCalledWith('refus non compté, utilisateur u1', mongo);
  });

  it('l’Analyse passe le débit sous son tour, et son refus hors sujet compte toujours', async () => {
    const { all, store, complete } = deps();
    complete.mockResolvedValue({ calls: [], usage, text: JSON.stringify({ reply: { refuse: 'out_of_scope' } }) });
    store.passTurn.mockResolvedValue(true);
    store.forgive.mockResolvedValue(true);
    expect((await scoreAnalyze(all, question, 'c')).status).toBe(200);
    expect(store.passTurn).toHaveBeenCalledWith('u1', TURN_ID, 'score.analyze', NOW);
    expect(store.throttle).not.toHaveBeenCalled();
    expect(store.forgive).not.toHaveBeenCalled();
    expect(store.offend).toHaveBeenCalledWith('u1', NOW);
  });

  it('une panne du passage rend la place et remonte, comme une panne du limiteur', async () => {
    const { all, store } = deps();
    store.passTurn.mockRejectedValue(new Error('mongo'));
    await expect(scoreEdit(all, body({ turnId: TURN_ID }), 'c')).rejects.toThrow('mongo');
    expect(store.releaseSlot).toHaveBeenCalled();
  });
});
