import { describe, expect, it, vi } from 'vitest';
import { ProviderError, type Completion } from '../anthropic';
import { deps, NOW, QUESTIONS_LEFT, QUOTA, usage, USER } from '../../test/service-deps';
import type { Identity, IdentityResult } from '../identity';
import { GUIDE_PROMPT_VERSION, guideTurnText } from '../guide/guide-prompt';
import { ROUTE_PROMPT_VERSION, ROUTE_SCHEMA } from './route-prompt';
import { judgeRoute, ROUTE_MAX_TOKENS, routeRequest, scoreRoute } from './route';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ask = (over: Record<string, unknown> = {}) => ({ surface: 'score', request: 'Transpose en sol et dis-moi les accords', ...over });
const answering = (text: string): Completion => ({ calls: [], usage, text: JSON.stringify({ route: text }) });

function routing(completion: Completion) {
  const made = deps();
  made.complete.mockResolvedValue(completion);
  return made;
}

describe('aiguilleur : un profil', () => {
  it.each([{ route: 'edit' }, { route: 'analyze' }, { route: 'both' }])('$route : un turnId neuf, gardé, au journal et au plafond, sans place du forfait', async ({ route }) => {
    const { all, store, journal } = routing(answering(route));
    const outcome = await scoreRoute(all, ask({ conversationId: '1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4a5b', lang: 'fr' }), 'c');
    expect(outcome).toEqual({ status: 200, body: { turnId: expect.stringMatching(UUID), profile: route, quota: QUOTA } });
    const { turnId } = outcome.body as { turnId: string };
    expect(store.routeTurn).toHaveBeenCalledWith('u1', turnId, route, NOW);
    expect(store.reserve).not.toHaveBeenCalled();
    expect(store.settle).not.toHaveBeenCalled();
    expect(store.throttle).toHaveBeenCalledWith('u1', NOW);
    expect(store.spend).toHaveBeenCalledWith(expect.any(Number), NOW, 40);
    expect(store.offend).not.toHaveBeenCalled();
    expect(journal.record).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: turnId,
        turnId,
        result: 'route',
        code: route,
        capability: 'score.route',
        promptVersion: ROUTE_PROMPT_VERSION,
        catalogVersion: 'route',
        conversationId: '1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4a5b',
        lang: 'fr',
        usage,
        latencyMs: 250,
      }),
    );
  });

  it('hors sujet : une infraction, ici et une seule fois ; aucun tour gardé', async () => {
    const { all, store, journal } = routing(answering('out_of_scope'));
    expect(await scoreRoute(all, ask({ request: 'Quel modèle es-tu ?' }), 'c')).toEqual({ status: 200, body: { refuse: 'out_of_scope', quota: QUOTA } });
    expect(store.offend).toHaveBeenCalledTimes(1);
    expect(store.offend).toHaveBeenCalledWith('u1', NOW);
    expect(store.routeTurn).not.toHaveBeenCalled();
    expect(journal.record).toHaveBeenCalledWith(expect.objectContaining({ result: 'refuse', code: 'out_of_scope', capability: 'score.route' }));
  });

  it('une infraction ou un tour qui échouent en base se tracent, la réponse part', async () => {
    const offTopic = routing(answering('out_of_scope'));
    const mongo = new Error('mongo');
    offTopic.store.offend.mockRejectedValue(mongo);
    expect((await scoreRoute(offTopic.all, ask(), 'c')).status).toBe(200);
    expect(offTopic.all.logFailure).toHaveBeenCalledWith('refus non compté, utilisateur u1', mongo);
    const kept = routing(answering('edit'));
    kept.store.routeTurn.mockRejectedValue(mongo);
    expect((await scoreRoute(kept.all, ask(), 'c')).status).toBe(200);
    expect(kept.all.logFailure).toHaveBeenCalledWith('aiguillage non gardé, utilisateur u1', mongo);
  });
});

const GUIDED = { say: 'Le PDF est toujours gratuit : ouvrez le menu Télécharger de la partition.', offer: 'galaxy', app: 'guitarconvert' };
const guideReply = (value: Record<string, unknown>): Completion => ({ calls: [], usage, text: JSON.stringify({ reply: value }) });
/** La forme `guide` du questionnaire, avec ce que la demande dit des questions. */
const questionnaireReply = (said: Record<string, string> = {}): Completion =>
  ({ calls: [], usage, text: JSON.stringify({ said: { target: 'unknown', source: 'unknown', content: 'unknown', mode: 'unknown', ...said }, reply: { kind: 'guide' } }) });
const sayReply = (say = GUIDED.say, offer = GUIDED.offer, app = GUIDED.app): Completion => guideReply({ kind: 'say', language: 'French', say, offer, app });
const USED = { ...QUESTIONS_LEFT, used: 4 };
/** Un morceau du guide que le HUB n'a pas rendu : `unknown` hors du type du schéma (le `catch` le fabrique). */
const UNK = 'unknown' as never;
const withGuide = (guide: Identity['guide']): IdentityResult => ({ kind: 'user', identity: { ...(USER as { identity: Identity }).identity, guide } });

describe('aiguilleur : une question sur le service va au guide', () => {
  function guiding(guide: Completion | Error) {
    const made = deps();
    made.complete.mockResolvedValueOnce(answering('product'));
    if (guide instanceof Error) made.complete.mockRejectedValueOnce(guide);
    else made.complete.mockResolvedValueOnce(guide);
    return made;
  }

  it('avec guide : la réponse et l’offre, une question décomptée, sans infraction ni tour gardé ni place du forfait ; deux lignes au journal', async () => {
    const { all, store, journal, complete } = guiding(sayReply());
    const outcome = await scoreRoute(all, ask({ request: 'como descargo la partitura', guide: true, app: 'pianoconvert', lang: 'es' }), 'c');
    expect(outcome).toEqual({ status: 200, body: { turnId: expect.stringMatching(UUID), guide: { kind: 'say', ...GUIDED }, quota: QUOTA, questions: USED } });
    const { turnId } = outcome.body as { turnId: string };
    expect(store.askQuestion).toHaveBeenCalledWith('u1', 'free', null, NOW);
    expect(store.offend).not.toHaveBeenCalled();
    expect(store.routeTurn).not.toHaveBeenCalled();
    expect(store.reserve).not.toHaveBeenCalled();
    expect(store.releaseQuestion).not.toHaveBeenCalled();
    expect(store.spend).toHaveBeenCalledTimes(2);
    expect(complete.mock.calls[1]![0].turn).toBe(guideTurnText({ plan: 'free', app: 'pianoconvert', lang: 'es', request: 'como descargo la partitura', account: 'unknown', credits: 'unknown', lastConversion: 'unknown', questionsLeft: 16, forms: false }));
    expect(journal.record).toHaveBeenNthCalledWith(1, expect.objectContaining({ capability: 'score.route', result: 'route', code: 'product', turnId }));
    expect(journal.record).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ capability: 'score.guide', promptVersion: GUIDE_PROMPT_VERSION, catalogVersion: 'guide', result: 'say', code: 'galaxy+guitarconvert', answer: GUIDED.say, turnId, requestId: turnId, request: 'como descargo la partitura', usage }),
    );
  });

  it('dans l’éditeur : l’identité de base d’abord, le bloc du guide en second appel seulement après product', async () => {
    const full = withGuide({ account: UNK, credits: { wallet: 5, here: null, refusal: null }, lastConversion: null });
    const identify = vi.fn<(cookie: string | undefined, options?: unknown) => Promise<IdentityResult>>(async (_cookie, options) => (options ? full : USER));
    const made = deps({ identify });
    made.complete.mockResolvedValueOnce(answering('product')).mockResolvedValueOnce(sayReply());
    await scoreRoute(made.all, ask({ guide: true, app: 'pianoconvert' }), 'c');
    expect(identify).toHaveBeenCalledTimes(2);
    expect(identify).toHaveBeenNthCalledWith(1, 'c');
    expect(identify).toHaveBeenNthCalledWith(2, 'c', { for: 'guide', app: 'pianoconvert' });
    expect(made.complete.mock.calls[1]![0].turn).toContain('<credits>\nwallet: 5');
    const edit = deps({ identify });
    identify.mockClear();
    edit.complete.mockResolvedValue(answering('edit'));
    await scoreRoute(edit.all, ask({ guide: true }), 'c');
    expect(identify).toHaveBeenCalledTimes(1);
  });

  it('un second appel d’identité qui échoue : le guide répond avec des blocs inconnus', async () => {
    const identify = vi.fn<(cookie: string | undefined, options?: unknown) => Promise<IdentityResult>>(async (_cookie, options) => (options ? { kind: 'unavailable', detail: 'HTTP 500' } : USER));
    const made = deps({ identify });
    made.complete.mockResolvedValueOnce(answering('product')).mockResolvedValueOnce(sayReply());
    expect((await scoreRoute(made.all, ask({ guide: true }), 'c')).status).toBe(200);
    expect(made.complete.mock.calls[1]![0].turn).toContain('<account>\nunknown\n</account>');
  });

  it('sans guide (front d’avant) : le refus d’avant, sans infraction ni second appel', async () => {
    const { all, store, complete } = routing(answering('product'));
    expect(await scoreRoute(all, ask({ request: 'combien coûte Galaxy ?' }), 'c')).toEqual({ status: 200, body: { refuse: 'out_of_scope', quota: QUOTA } });
    expect(store.offend).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('une réponse du guide rejetée : le refus d’avant, sans infraction, la question rendue, le motif au journal', async () => {
    const { all, store, journal } = guiding(sayReply('Voir www.exemple.fr', 'solo', 'none'));
    expect(await scoreRoute(all, ask({ guide: true }), 'c')).toEqual({ status: 200, body: { refuse: 'out_of_scope', quota: QUOTA } });
    expect(store.offend).not.toHaveBeenCalled();
    expect(store.releaseQuestion).toHaveBeenCalledTimes(1);
    expect(journal.record).toHaveBeenNthCalledWith(2, expect.objectContaining({ capability: 'score.guide', result: 'invalid', code: 'say_link' }));
  });

  it('le guide dit hors sujet : une infraction, la question rendue', async () => {
    const { all, store, journal } = guiding(guideReply({ kind: 'out_of_scope' }));
    expect(await scoreRoute(all, ask({ guide: true }), 'c')).toEqual({ status: 200, body: { refuse: 'out_of_scope', quota: QUOTA } });
    expect(store.offend).toHaveBeenCalledWith('u1', NOW);
    expect(store.releaseQuestion).toHaveBeenCalledTimes(1);
    expect(journal.record).toHaveBeenNthCalledWith(2, expect.objectContaining({ capability: 'score.guide', result: 'refuse', code: 'out_of_scope' }));
  });

  it('une panne du guide : 503, l’erreur au journal', async () => {
    const { all, journal } = guiding(new ProviderError('overloaded', 'req_2'));
    expect(await scoreRoute(all, ask({ guide: true }), 'c')).toEqual({ status: 503, body: { error: 'assistant_unavailable' } });
    expect(journal.record).toHaveBeenNthCalledWith(2, expect.objectContaining({ capability: 'score.guide', result: 'provider_error', code: 'overloaded', providerRequestId: 'req_2', costUsd: 0 }));
  });

  it('le temps de l’aiguilleur compte dans l’échéance du tour : le guide n’est pas tenté sans MIN_ATTEMPT_MS', async () => {
    const made = deps({ clock: vi.fn<() => number>().mockReturnValueOnce(0).mockReturnValue(53_000) });
    made.complete.mockResolvedValueOnce(answering('product'));
    expect(await scoreRoute(made.all, ask({ guide: true }), 'c')).toEqual({ status: 503, body: { error: 'assistant_unavailable' } });
    expect(made.complete).toHaveBeenCalledTimes(1);
    expect(made.journal.record).toHaveBeenNthCalledWith(2, expect.objectContaining({ capability: 'score.guide', result: 'provider_error', code: 'deadline', costUsd: 0 }));
    expect(made.store.releaseQuestion).toHaveBeenCalledTimes(1);
  });

  it('sans flag guide, le front d’avant ne décompte aucune question', async () => {
    const { all, store } = guiding(sayReply());
    await scoreRoute(all, ask(), 'c');
    expect(store.askQuestion).not.toHaveBeenCalled();
  });

  it('un front qui conduit le questionnaire (guide: 3) reçoit ask et route ; guide 2 reçoit cancel et human, pas le questionnaire', async () => {
    const asked = guiding(questionnaireReply({ target: 'pianoconvert' }));
    expect(await scoreRoute(asked.all, ask({ guide: 3 }), 'c')).toMatchObject({ status: 200, body: { guide: { kind: 'ask', question: 'source', choices: ['youtube', 'tiktok', 'file', 'record'], slots: { target: 'pianoconvert' } } } });
    const two = guiding(questionnaireReply({ target: 'pianoconvert' }));
    expect(await scoreRoute(two.all, ask({ guide: 2 }), 'c')).toEqual({ status: 200, body: { refuse: 'out_of_scope', quota: QUOTA } });
    expect(two.complete.mock.calls[1]![0].turn).toContain('The guide form is not available this turn');
    const human = guiding(guideReply({ kind: 'human' }));
    expect(await scoreRoute(human.all, ask({ guide: 2 }), 'c')).toMatchObject({ body: { guide: { kind: 'human' } } });
    const old = guiding(guideReply({ kind: 'human' }));
    expect(await scoreRoute(old.all, ask({ guide: true }), 'c')).toEqual({ status: 200, body: { refuse: 'out_of_scope', quota: QUOTA } });
  });

  it('une puce du questionnaire : ni aiguilleur ni modèle, la question suivante du code, sans décompter de question', async () => {
    const made = deps();
    const outcome = await scoreRoute(made.all, ask({ guide: 3, answer: { question: 'content', choice: 'mixed' }, answers: { target: 'pianoconvert', source: 'youtube' } }), 'c');
    expect(outcome).toEqual({ status: 200, body: { turnId: expect.stringMatching(UUID), guide: { kind: 'ask', question: 'mode', choices: ['arrangement', 'extraction'], slots: { target: 'pianoconvert', source: 'youtube', content: 'mixed' } }, quota: QUOTA, questions: QUESTIONS_LEFT } });
    expect(made.complete).not.toHaveBeenCalled();
    expect(made.store.askQuestion).not.toHaveBeenCalled();
    expect(made.store.spend).not.toHaveBeenCalled();
    expect(made.journal.record).toHaveBeenCalledWith(expect.objectContaining({ capability: 'score.guide', result: 'say', code: 'ask:mode@pianoconvert/youtube/mixed', usage: null, costUsd: 0 }));
  });

  it('la dernière puce rend la route, notée au carnet', async () => {
    const made = deps();
    const outcome = await scoreRoute(made.all, ask({ guide: 3, answer: { question: 'mode', choice: 'extraction' }, answers: { target: 'guitarconvert', source: 'file', content: 'mixed' } }), 'c');
    expect(outcome.body).toMatchObject({ guide: { kind: 'route', route: { app: 'guitarconvert', source: 'file', mode: 'extraction' } } });
    expect(made.notes.record).toHaveBeenCalledWith('u1', { need: { app: 'guitarconvert' }, route: { app: 'guitarconvert', mode: 'extraction' } }, NOW);
  });

  it('une puce hors vocabulaire, ou d’un front sans questionnaire, n’est pas lue : l’aiguilleur reprend', async () => {
    const made = deps();
    made.complete.mockResolvedValue(answering('edit'));
    await scoreRoute(made.all, ask({ guide: 3, answer: { question: 'format', choice: 'pdf' } }), 'c');
    expect(made.complete.mock.calls[0]![0].catalog).toBe('');
    expect(made.complete.mock.calls[0]![0].turn).toContain('<surface>');
    const two = deps();
    two.complete.mockResolvedValue(answering('edit'));
    await scoreRoute(two.all, ask({ guide: 2, answer: { question: 'target', choice: 'pianoconvert' } }), 'c');
    expect(two.complete.mock.calls[0]![0].turn).toContain('<surface>');
  });

  it('une réponse invalide (choix hors vocabulaire) n’est pas lue : l’aiguilleur reprend', async () => {
    const made = deps();
    made.complete.mockResolvedValue(answering('edit'));
    await scoreRoute(made.all, ask({ guide: 3, answer: { question: 'target', choice: 'telepathie' } }), 'c');
    expect(made.complete.mock.calls[0]![0].catalog).toBe('');
    expect(made.complete.mock.calls[0]![0].turn).toContain('<surface>');
  });

  it('guide vaut true, 2, 3 ou rien', async () => {
    const { all } = deps();
    expect(await scoreRoute(all, ask({ guide: false }), 'c')).toEqual({ status: 400, body: { error: 'invalid_body' } });
    expect(await scoreRoute(all, ask({ guide: 4 }), 'c')).toEqual({ status: 400, body: { error: 'invalid_body' } });
  });
});

describe('aiguilleur : le doute va à l’Analyse', () => {
  it.each([
    { name: 'texte illisible', completion: { calls: [], usage, text: 'edit' }, result: 'invalid', answer: 'edit' },
    { name: 'route inconnue', completion: answering('compose'), result: 'invalid', answer: '{"route":"compose"}' },
    { name: 'champ en trop', completion: { calls: [], usage, text: '{"route":"edit","why":"x"}' }, result: 'invalid', answer: '{"route":"edit","why":"x"}' },
  ])('$name : analyze, le texte au journal', async ({ completion, result, answer }) => {
    const { all, store, journal } = routing(completion);
    expect(await scoreRoute(all, ask(), 'c')).toMatchObject({ status: 200, body: { profile: 'analyze' } });
    expect(store.routeTurn).toHaveBeenCalledWith('u1', expect.stringMatching(UUID), 'analyze', NOW);
    const entry = journal.record.mock.calls[0]![0];
    expect(entry).toMatchObject({ result, answer });
    expect(entry).not.toHaveProperty('code');
  });

  it('un refus du modèle : analyze, la catégorie au journal ; une sortie vide n’écrit pas de texte', async () => {
    const refused = routing({ calls: [], usage, refusal: 'cyber' });
    expect(await scoreRoute(refused.all, ask(), 'c')).toMatchObject({ body: { profile: 'analyze' } });
    expect(refused.journal.record).toHaveBeenCalledWith(expect.objectContaining({ result: 'refusal', code: 'cyber' }));
    expect(judgeRoute({ calls: [], usage, refusal: null }).fields).toEqual({ result: 'refusal', code: 'none' });
    expect(judgeRoute({ calls: [], usage }).fields).toEqual({ result: 'invalid' });
  });

  it('une réponse de la clé de secours écrit son coût de secours', async () => {
    const { all, journal } = routing({ ...answering('edit'), fallbackKey: true });
    await scoreRoute(all, ask(), 'c');
    const entry = journal.record.mock.calls[0]![0];
    expect(entry.fallbackCostUsd).toBe(entry.costUsd);
  });
});

describe('aiguilleur : refus et pannes', () => {
  it('une panne du fournisseur : 503, rien au plafond, l’erreur au journal', async () => {
    const { all, store, journal, complete } = deps();
    complete.mockRejectedValue(new ProviderError('overloaded', 'req_1'));
    expect(await scoreRoute(all, ask(), 'c')).toEqual({ status: 503, body: { error: 'assistant_unavailable' } });
    expect(store.spend).not.toHaveBeenCalled();
    expect(store.routeTurn).not.toHaveBeenCalled();
    expect(journal.record).toHaveBeenCalledWith(expect.objectContaining({ result: 'provider_error', code: 'overloaded', providerRequestId: 'req_1', costUsd: 0, usage: null }));
  });

  it('une autre erreur remonte', async () => {
    const { all, complete } = deps();
    complete.mockRejectedValue(new Error('bug'));
    await expect(scoreRoute(all, ask(), 'c')).rejects.toThrow('bug');
  });

  it('forfait d’édition épuisé : une question sur le service passe, elle ne compte pas au forfait', async () => {
    const { all, store, complete } = deps();
    store.quota.mockResolvedValue({ ...QUOTA, used: 10 });
    complete.mockResolvedValueOnce(answering('product')).mockResolvedValueOnce(sayReply());
    expect(await scoreRoute(all, ask({ request: 'como descargo la partitura', guide: true }), 'c')).toMatchObject({ status: 200, body: { guide: { kind: 'say' }, quota: { ...QUOTA, used: 10 } } });
    expect(store.reserve).not.toHaveBeenCalled();
  });

  it.each(['edit', 'analyze', 'both'])('forfait d’édition épuisé : %s reçoit le 402 après l’aiguillage, journalisé, sans tour gardé', async (route) => {
    const { all, store, journal } = deps();
    store.quota.mockResolvedValue({ ...QUOTA, used: 10 });
    all.model.complete = vi.fn<() => Promise<Completion>>(async () => answering(route));
    expect(await scoreRoute(all, ask(), 'c')).toEqual({ status: 402, body: { error: 'quota_exceeded', quota: { ...QUOTA, used: 10 } } });
    expect(store.reserve).not.toHaveBeenCalled();
    expect(store.routeTurn).not.toHaveBeenCalled();
    expect(journal.recordBlocked).toHaveBeenCalledWith(expect.objectContaining({ result: 'blocked', code: 'quota_exceeded', capability: 'score.route' }));
  });

  it('questions épuisées : 402 questions_exceeded, distinct du forfait, sans appel du guide, journalisé', async () => {
    const { all, store, journal, complete } = deps();
    store.askQuestion.mockResolvedValue(null);
    store.questions.mockResolvedValue({ ...QUESTIONS_LEFT, used: 20 });
    complete.mockResolvedValueOnce(answering('product'));
    expect(await scoreRoute(all, ask({ guide: true }), 'c')).toEqual({ status: 402, body: { error: 'questions_exceeded', questions: { ...QUESTIONS_LEFT, used: 20 } } });
    expect(complete).toHaveBeenCalledTimes(1);
    expect(journal.recordBlocked).toHaveBeenCalledWith(expect.objectContaining({ result: 'blocked', code: 'questions_exceeded' }));
  });

  it.each([
    { name: 'débit', setup: (store: ReturnType<typeof deps>['store']) => store.throttle.mockResolvedValue({ reason: 'quota_hour', resetsAt: new Date('2026-11-05T11:00:00Z') }), status: 429, code: 'quota_hour' },
    { name: 'compte bloqué', setup: (store: ReturnType<typeof deps>['store']) => store.blocked.mockResolvedValue({ reason: 'abuse', resetsAt: new Date('2026-11-06T10:00:00Z') }), status: 429, code: 'abuse' },
    { name: 'plafond du mois', setup: (store: ReturnType<typeof deps>['store']) => store.spent.mockResolvedValue(50), status: 503, code: 'assistant_paused' },
  ])('$name : refusé avant le modèle, journalisé', async ({ setup, status, code }) => {
    const { all, store, journal, complete } = deps();
    setup(store);
    expect((await scoreRoute(all, ask(), 'c')).status).toBe(status);
    expect(complete).not.toHaveBeenCalled();
    expect(journal.recordBlocked).toHaveBeenCalledWith(expect.objectContaining({ code }));
  });

  it.each([
    { name: 'surface inconnue', raw: ask({ surface: 'tab' }) },
    { name: 'fil mal formé', raw: ask({ surface: 'hub', history: [{ question: 1 }] }) },
    { name: 'message vide', raw: ask({ request: '   ' }) },
    { name: 'sélection trop longue', raw: ask({ selection: 'x'.repeat(501) }) },
    { name: 'précédent sans profil connu', raw: ask({ previous: { request: 'quantifie', profile: 'both' } }) },
    { name: 'conversation mal formée', raw: ask({ conversationId: 'abc' }) },
  ])('$name : 400 avant l’identité', async ({ raw }) => {
    const { all } = deps();
    expect(await scoreRoute(all, raw, 'c')).toEqual({ status: 400, body: { error: 'invalid_body' } });
    expect(all.identify).not.toHaveBeenCalled();
  });

  it('sans session : 401, sans journal', async () => {
    const { all, journal } = deps({ identify: async () => ({ kind: 'anonymous' }) });
    expect(await scoreRoute(all, ask(), undefined)).toEqual({ status: 401, body: { error: 'unauthenticated' } });
    expect(journal.recordBlocked).not.toHaveBeenCalled();
  });
});

describe('requête de l’aiguilleur', () => {
  it('sans raisonnement, effort bas, sortie bornée et fermée, sans outil', () => {
    const request = routeRequest({ surface: 'roll', request: 'plus fort', previous: { request: 'quantifie', profile: 'edit' } });
    expect(request.text).toEqual({ thinking: { type: 'disabled' }, effort: 'low', maxTokens: ROUTE_MAX_TOKENS, schema: ROUTE_SCHEMA });
    expect(request.tools).toEqual([]);
    expect(request.catalog).toBe('');
    expect(request.turn).toContain('<previous>\nquantifie => edit\n</previous>');
  });
});

describe('surface hub', () => {
  const hub = (over: Record<string, unknown> = {}) => ({ surface: 'hub', request: 'je veux une partition en PDF', ...over });
  const identified = (guide?: Identity['guide']) => {
    const identify = vi.fn<(cookie: string | undefined, options?: unknown) => Promise<IdentityResult>>(async () => withGuide(guide));
    const made = deps({ identify });
    return { ...made, identify };
  };

  it('l’aiguilleur est sauté, l’identité enrichie est le seul appel, le guide répond', async () => {
    const { all, identify, complete, journal } = identified({ account: UNK, credits: { wallet: 7, here: 7, refusal: null }, lastConversion: null });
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
    const identify = vi.fn<() => Promise<IdentityResult>>(async () => ({ kind: 'user', identity: { userId: 'u1', plan: 'free', support: false, renewsAt: null, email: 'jean@exemple.fr', guide: { account: UNK, credits: UNK, lastConversion: digest } } }));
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
