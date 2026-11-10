import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { deps, NOW, QUOTA, REQUEST_ID } from '../test/service-deps';
import { fingerprint, run, type Answered, type Profile, type Speech } from './pipeline';
import { SAY_MAX } from './say';

/**
 * Un profil qui répond par une phrase (`say`), comme le fera l'Analyse (spec 2026-11-10-chopy-analyse-musicale D5) :
 * le compteur est celui de l'Édition, la place réservée reste prise quand la réponse part, et se rend sinon.
 */
type Reply = { say: string } | { refuse: 'out_of_scope' | 'not_understood' } | { clarify: 'which_part' } | { reroute: 'edit' };
type Body = { requestId: string; question: string };

const bodySchema = z.object({ requestId: z.uuid(), question: z.string().min(1).max(300) });

function profile(reply: Reply | Error | 'provider_error'): Profile<Body, Reply> {
  return {
    capability: 'score.analyze',
    settleOn: 'reply',
    says: { max: SAY_MAX, unclear: { refuse: 'not_understood' } },
    promptVersion: () => 'abcd1234',
    parse: (raw) => {
      const parsed = bodySchema.safeParse(raw);
      return parsed.success ? { body: parsed.data } : { status: 400, body: { error: 'invalid_body' } };
    },
    counted: ({ requestId, question }) => ({ requestId, request: question }),
    entryOf: (all, { identity, body, now }) => ({
      at: now,
      userId: identity.userId,
      requestId: body.requestId,
      history: 0,
      plan: identity.plan,
      catalogVersion: 'none',
      model: all.modelName,
      shape: { measures: 4, parts: ['piano'], selection: null, notesSent: 0 },
      request: body.question,
    }),
    delivers: (sent) => 'say' in sent,
    complete: async (all, admitted, start): Promise<Answered<Reply>> => {
      if (reply instanceof Error) throw reply;
      const base = { ...profile(reply).entryOf(all, admitted), latencyMs: Math.round(all.clock() - start) };
      if (reply === 'provider_error') return { outcome: { status: 503, body: { error: 'assistant_unavailable' } }, entry: { ...base, usage: null, costUsd: 0, result: 'provider_error' }, costUsd: null, offense: false };
      const usage = { input: 10, cacheRead: 0, cacheWrite: 0, output: 5 };
      return {
        outcome: { status: 200, body: { ...reply, quota: admitted.quota } },
        entry: { ...base, usage, costUsd: 0.001, ...('say' in reply ? { result: 'say', answer: reply.say } : { result: 'refuse', code: 'refuse' in reply ? reply.refuse : 'other' }) },
        costUsd: 0.001,
        offense: 'refuse' in reply && reply.refuse === 'out_of_scope',
      };
    },
  };
}

const question = { requestId: REQUEST_ID, question: 'Dans quelle tonalité est ce morceau ?' };

describe('run : une question sur le compteur unique (D5)', () => {
  it('une réponse say garde la place réservée : la question compte, sans retenue ni règlement', async () => {
    const { all, store, journal } = deps();
    const outcome = await run(all, profile({ say: 'Sol majeur.' }), question, 'c');
    expect(outcome).toEqual({ status: 200, body: { say: 'Sol majeur.', quota: { ...QUOTA, used: 4 } } });
    expect(store.reserve).toHaveBeenCalledWith('u1', 'free', null, NOW);
    expect(store.releaseSlot).not.toHaveBeenCalled();
    expect(store.remember).not.toHaveBeenCalled();
    expect(store.settle).not.toHaveBeenCalled();
    expect(store.spend).toHaveBeenCalledWith(0.001, NOW, 40);
    expect(journal.record).toHaveBeenCalledWith(expect.objectContaining({ capability: 'score.analyze', promptVersion: 'abcd1234', request: question.question, result: 'say', answer: 'Sol majeur.' }));
  });

  it.each([
    ['Visitez bit.ly/x pour la suite.', 'say_domain'],
    ['Sol\u200b majeur.', 'say_invisible'],
    ['a'.repeat(SAY_MAX + 1), 'say_too_long'],
  ])('une phrase refusée par le validateur commun (D2) rend not_understood : place rendue, sans infraction, journalisée avec son motif (%#)', async (say, code) => {
    const { all, store, journal } = deps();
    const outcome = await run(all, profile({ say }), question, 'c');
    expect(outcome).toEqual({ status: 200, body: { refuse: 'not_understood', quota: QUOTA } });
    expect(store.releaseSlot).toHaveBeenCalledWith('u1', null, NOW);
    expect(store.offend).not.toHaveBeenCalled();
    expect(store.spend).toHaveBeenCalledWith(0.001, NOW, 40);
    expect(journal.record).toHaveBeenCalledWith(expect.objectContaining({ capability: 'score.analyze', result: 'invalid', code, answer: say.slice(0, 2000) }));
  });

  it('un profil qui peut répondre par une phrase déclare son contrôle : le type l’exige', () => {
    const { says: _unused, ...silent } = profile({ say: 'x' });
    // @ts-expect-error une réponse `say` sans `says` partirait sans passer par le validateur commun
    const unchecked: Profile<Body, Reply> = silent;
    expect(unchecked.capability).toBe('score.analyze');
  });

  it('une phrase arrivée sans contrôle déclaré (profil forcé hors du type) ne part pas : 503, place rendue, appel journalisé et dépensé', async () => {
    const { all, store, journal } = deps();
    const { says: _unused, ...silent } = profile({ say: 'Visitez promo.shop' });
    expect(await run(all, silent as unknown as Profile<Body, Reply>, question, 'c')).toEqual({ status: 503, body: { error: 'assistant_unavailable' } });
    expect(store.releaseSlot).toHaveBeenCalledWith('u1', null, NOW);
    expect(store.offend).not.toHaveBeenCalled();
    expect(store.spend).toHaveBeenCalledWith(0.001, NOW, 40);
    expect(journal.record).toHaveBeenCalledWith(expect.objectContaining({ result: 'invalid', code: 'say_unchecked', answer: 'Visitez promo.shop' }));
    expect(all.logFailure).toHaveBeenCalledWith(expect.stringContaining('says'), expect.any(Error));
  });

  it('la réponse de secours n’est pas une phrase : le type l’interdit, sinon elle partirait sans contrôle', () => {
    // @ts-expect-error une phrase de secours ne passerait pas par le validateur et garderait la place
    const speech: Speech<Reply> = { max: SAY_MAX, unclear: { say: 'x' } };
    expect(speech.max).toBe(SAY_MAX);
  });

  it.each<Reply>([{ refuse: 'not_understood' }, { refuse: 'out_of_scope' }, { clarify: 'which_part' }, { reroute: 'edit' }])('%o ne coûte rien : la place se rend', async (reply) => {
    const { all, store } = deps();
    const outcome = await run(all, profile(reply), question, 'c');
    expect(outcome).toEqual({ status: 200, body: { ...reply, quota: QUOTA } });
    expect(store.releaseSlot).toHaveBeenCalledWith('u1', null, NOW);
  });

  it('un échec du fournisseur ou un délai dépassé ne coûte rien et ne dépense rien', async () => {
    const { all, store, journal } = deps();
    expect(await run(all, profile('provider_error'), question, 'c')).toEqual({ status: 503, body: { error: 'assistant_unavailable' } });
    expect(store.releaseSlot).toHaveBeenCalledWith('u1', null, NOW);
    expect(store.spend).not.toHaveBeenCalled();
    expect(journal.record).toHaveBeenCalledWith(expect.objectContaining({ capability: 'score.analyze', result: 'provider_error' }));
  });

  it('une panne en cours de tour rend la place puis remonte', async () => {
    const { all, store } = deps();
    await expect(run(all, profile(new Error('panne')), question, 'c')).rejects.toThrow('panne');
    expect(store.releaseSlot).toHaveBeenCalledWith('u1', null, NOW);
  });

  it('un refus hors sujet compte au compteur d’abus partagé avec l’Édition', async () => {
    const { all, store } = deps();
    await run(all, profile({ refuse: 'out_of_scope' }), question, 'c');
    expect(store.offend).toHaveBeenCalledWith('u1', NOW);
    const calm = deps();
    await run(calm.all, profile({ refuse: 'not_understood' }), question, 'c');
    expect(calm.store.offend).not.toHaveBeenCalled();
  });

  it('au forfait épuisé, la question est refusée comme une modification, et le refus est journalisé à son profil', async () => {
    const { all, store, journal } = deps();
    store.reserve.mockResolvedValue(null);
    expect(await run(all, profile({ say: 'Sol majeur.' }), question, 'c')).toEqual({ status: 402, body: { error: 'quota_exceeded', quota: QUOTA } });
    expect(journal.recordBlocked).toHaveBeenCalledWith(expect.objectContaining({ capability: 'score.analyze', promptVersion: 'abcd1234', result: 'blocked', code: 'quota_exceeded' }));
  });

  it('un compte bloqué pour récidive l’est pour tous les profils', async () => {
    const { all, store } = deps();
    store.blocked.mockResolvedValue({ reason: 'abuse', resetsAt: new Date('2026-11-05T11:00:00Z') });
    expect(await run(all, profile({ say: 'x' }), question, 'c')).toEqual({ status: 429, body: { error: 'rate_limited', reason: 'abuse', resetsAt: '2026-11-05T11:00:00.000Z' } });
    expect(store.reserve).not.toHaveBeenCalled();
  });

  it('une question ne prend jamais de nouvel essai gratuit, même sous l’identifiant d’une modification retenue', async () => {
    const { all, store } = deps();
    store.claimRetry.mockResolvedValue(true);
    // @ts-expect-error un profil réglé à la réponse ne déclare pas de nouvel essai : le type l'interdit
    const retrying: Profile<Body, Reply> = { ...profile({ say: 'Sol majeur.' }), retries: () => true };
    await run(all, retrying, question, 'c');
    expect(store.claimRetry).not.toHaveBeenCalled();
    expect(store.reserve).toHaveBeenCalledWith('u1', 'free', null, NOW);
  });

  it('un corps refusé par le profil rend 400 sans demander l’identité', async () => {
    const { all } = deps();
    expect(await run(all, profile({ say: 'x' }), { question: '' }, 'c')).toEqual({ status: 400, body: { error: 'invalid_body' } });
    expect(all.identify).not.toHaveBeenCalled();
  });
});

describe('fingerprint', () => {
  it('rend 8 caractères hexadécimaux, stables, qui changent avec le texte', () => {
    expect(fingerprint('consignes')).toMatch(/^[0-9a-f]{8}$/);
    expect(fingerprint('consignes')).toBe(fingerprint('consignes'));
    expect(fingerprint('consignes')).not.toBe(fingerprint('consignes.'));
  });
});
