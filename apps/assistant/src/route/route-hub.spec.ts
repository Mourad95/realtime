import { describe, expect, it, vi } from 'vitest';
import { deps, NOW, QUOTA } from '../../test/service-deps';
import { guideReply, questionnaireReply, sayReply, UNK, USED, UUID, withGuide } from '../../test/guide-replies';
import type { Identity, IdentityResult } from '../identity';
import { scoreRoute } from './route';

describe('surface hub', () => {
  const hub = (over: Record<string, unknown> = {}) => ({ surface: 'hub', request: 'je veux une partition en PDF', ...over });
  const identified = (guide?: Identity['guide']) => {
    const identify = vi.fn<(cookie: string | undefined, options?: unknown) => Promise<IdentityResult>>(async () => withGuide(guide));
    const made = deps({ identify });
    return { ...made, identify };
  };

  it('l’aiguilleur est sauté, l’identité enrichie est le seul appel, le guide répond', async () => {
    const { all, identify, complete, journal } = identified({ account: UNK, credits: { wallet: 7, here: 7, refusal: null }, lastConversion: null, promotion: null });
    complete.mockResolvedValue(questionnaireReply());
    const outcome = await scoreRoute(all, hub({ guide: 3, page: { kind: 'convert', app: 'pianoconvert', step: 'transcription-mode' } }), 'c');
    expect(outcome).toEqual({ status: 200, body: { turnId: expect.stringMatching(UUID), guide: { kind: 'ask', question: 'target', choices: expect.arrayContaining(['pianoconvert']), slots: {} }, quota: QUOTA, questions: USED } });
    expect(identify).toHaveBeenCalledTimes(1);
    expect(identify).toHaveBeenCalledWith('c', { for: 'guide', app: 'pianoconvert' });
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete.mock.calls[0]![0].turn).toContain('<page>\nkind: convert\napp: pianoconvert\nstep: transcription-mode\n</page>');
    expect(journal.record).toHaveBeenCalledTimes(1);
    expect(journal.record).toHaveBeenCalledWith(expect.objectContaining({ capability: 'score.guide', result: 'say', code: 'ask:target' }));
  });

  it('l’échéance du tour vaut aussi sans aiguilleur : temps passé depuis la demande, le guide n’est pas tenté', async () => {
    const identify = vi.fn<(cookie: string | undefined, options?: unknown) => Promise<IdentityResult>>(async () => withGuide(undefined));
    const made = deps({ identify, clock: vi.fn<() => number>().mockReturnValueOnce(0).mockReturnValue(53_000) });
    expect(await scoreRoute(made.all, hub(), 'c')).toEqual({ status: 503, body: { error: 'assistant_unavailable' } });
    expect(made.complete).not.toHaveBeenCalled();
    expect(made.journal.record).toHaveBeenCalledWith(expect.objectContaining({ capability: 'score.guide', result: 'provider_error', code: 'deadline', costUsd: 0 }));
    expect(made.store.releaseQuestion).toHaveBeenCalledTimes(1);
  });

  it('une page hors forme devient absente, un titre de lien est borné : jamais une erreur ni une URL au modèle', async () => {
    const { all, complete } = identified();
    complete.mockResolvedValue(sayReply());
    const outcome = await scoreRoute(all, hub({ page: { kind: 'https://exemple.fr', app: 'x' }, link: { title: 'x'.repeat(500) } }), 'c');
    expect(outcome.status).toBe(200);
    const turn = complete.mock.calls[0]![0].turn;
    expect(turn).not.toMatch(/<page>|exemple\.fr/);
    expect(turn).toContain(`title: ${'x'.repeat(120)}\n`);
    const partial = await scoreRoute(all, hub({ page: { kind: 'dashboard', step: 'inconnue', app: 'pianoconvert' } }), 'c');
    expect(partial.status).toBe(200);
    expect(complete.mock.calls[1]![0].turn).toContain('<page>\nkind: dashboard\napp: pianoconvert\n</page>');
  });

  it('le HUB reçoit toutes les formes sans demander guide', async () => {
    const { all, complete } = identified();
    complete.mockResolvedValue(guideReply({ kind: 'human' }));
    expect(await scoreRoute(all, hub(), 'c')).toMatchObject({ body: { guide: { kind: 'human' } } });
  });

  it('le lien collé et le fil arrivent au guide, balisés comme données', async () => {
    const { all, complete } = identified();
    complete.mockResolvedValue(sayReply());
    await scoreRoute(all, hub({ link: { title: 'Un titre', author: 'Un auteur' }, history: [{ question: 'bonjour', say: 'Bonjour.' }] }), 'c');
    const turn = complete.mock.calls[0]![0].turn;
    expect(turn).toContain('<link>\ntitle: Un titre\nauthor: Un auteur\n</link>');
    expect(turn).toContain('<history>\nbonjour => Bonjour.\n</history>');
  });

  it('le HUB n’a pas de forfait d’édition : un forfait épuisé ne bloque pas le guide', async () => {
    const { all, store, complete } = identified();
    store.quota.mockResolvedValue({ ...QUOTA, used: 10 });
    complete.mockResolvedValue(sayReply());
    expect((await scoreRoute(all, hub(), 'c')).status).toBe(200);
  });

  it('l’adresse, l’identifiant et l’id de conversion ne partent jamais au modèle', async () => {
    const digest = { id: 'conv-secret-42', app: 'pianoconvert', status: 'done', createdAt: '2026-11-17T10:00:00.000Z', stopped: false };
    const identify = vi.fn<() => Promise<IdentityResult>>(async () => ({ kind: 'user', identity: { userId: 'u1', plan: 'free', support: false, renewsAt: null, email: 'jean@exemple.fr', guide: { account: UNK, credits: UNK, lastConversion: digest, promotion: UNK } } }));
    const { all, complete } = deps({ identify });
    complete.mockResolvedValue(guideReply({ kind: 'human' }));
    const outcome = await scoreRoute(all, hub(), 'c');
    expect(outcome).toMatchObject({ body: { guide: { kind: 'human', lastConversionId: 'conv-secret-42' } } });
    expect(JSON.stringify(complete.mock.calls[0]![0])).not.toMatch(/conv-secret-42|jean@exemple|u1/);
  });

  it('questions épuisées sur le HUB : 402 questions_exceeded, sans modèle', async () => {
    const { all, store, complete } = identified();
    store.askQuestion.mockResolvedValue(null);
    expect(await scoreRoute(all, hub(), 'c')).toMatchObject({ status: 402, body: { error: 'questions_exceeded' } });
    expect(complete).not.toHaveBeenCalled();
  });

  it('les plafonds horaire et journalier restent : débit refusé, 429 avant le modèle', async () => {
    const { all, store, complete } = identified();
    store.throttle.mockResolvedValue({ reason: 'quota_hour', resetsAt: new Date('2026-11-05T11:00:00Z') });
    expect((await scoreRoute(all, hub(), 'c')).status).toBe(429);
    expect(complete).not.toHaveBeenCalled();
  });
});

describe('carnet du guide', () => {
  const hub = (over: Record<string, unknown> = {}) => ({ surface: 'hub', request: 'je veux une partition en PDF', ...over });
  const NOTED = { need: { app: 'guitarconvert' as const, format: 'guitarpro' as const }, lastOffer: { plan: 'galaxy' as const, at: new Date('2026-11-03T10:00:00Z') }, updatedAt: NOW };

  it('lu au tour du guide, il part au modèle en âges, sans date ; la réponse écrit ce qu’elle apporte', async () => {
    const { all, notes, complete } = deps();
    notes.read.mockResolvedValue(NOTED);
    complete.mockResolvedValue(sayReply());
    expect((await scoreRoute(all, hub(), 'c')).status).toBe(200);
    expect(notes.read).toHaveBeenCalledWith('u1', NOW);
    const turn = complete.mock.calls[0]![0].turn as string;
    // Un carnet d'avant le questionnaire porte encore un format : il ne part plus au modèle.
    expect(turn).toContain('<notes>\ninstrument_app: guitarconvert\nlast_offer: galaxy, 2 days ago\n</notes>');
    expect(turn).not.toContain('2026-11-03');
    expect(notes.record).toHaveBeenCalledWith('u1', { need: {}, offer: 'galaxy' }, NOW);
  });

  it('un carnet illisible : l’échec au log, le guide répond sans bloc carnet', async () => {
    const { all, notes, complete } = deps();
    notes.read.mockRejectedValue(new Error('mongo down'));
    complete.mockResolvedValue(sayReply());
    const outcome = await scoreRoute(all, hub(), 'c');
    expect(outcome.status).toBe(200);
    expect(all.logFailure).toHaveBeenCalledWith('carnet non lu, utilisateur u1', expect.any(Error));
    expect(complete.mock.calls[0]![0].turn).not.toContain('<notes>');
  });

  it('un tour hors sujet n’écrit rien au carnet', async () => {
    const { all, notes, complete } = deps();
    complete.mockResolvedValue(guideReply({ kind: 'out_of_scope' }));
    await scoreRoute(all, hub(), 'c');
    expect(notes.record).not.toHaveBeenCalled();
  });
});
