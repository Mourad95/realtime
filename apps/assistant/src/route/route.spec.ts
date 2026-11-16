import { describe, expect, it } from 'vitest';
import { ProviderError, type Completion } from '../anthropic';
import { deps, NOW, QUOTA, usage } from '../../test/service-deps';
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

describe('aiguilleur : une question sur le service va au guide', () => {
  function guiding(guide: Completion | Error) {
    const made = deps();
    made.complete.mockResolvedValueOnce(answering('product'));
    if (guide instanceof Error) made.complete.mockRejectedValueOnce(guide);
    else made.complete.mockResolvedValueOnce(guide);
    return made;
  }

  it('avec guide : la réponse et l’offre, sans infraction, sans tour gardé ni place du forfait ; deux lignes au journal', async () => {
    const { all, store, journal, complete } = guiding({ calls: [], usage, text: JSON.stringify({ language: 'Spanish', ...GUIDED }) });
    const outcome = await scoreRoute(all, ask({ request: 'como descargo la partitura', guide: true, app: 'pianoconvert', lang: 'es' }), 'c');
    expect(outcome).toEqual({ status: 200, body: { turnId: expect.stringMatching(UUID), guide: GUIDED, quota: QUOTA } });
    const { turnId } = outcome.body as { turnId: string };
    expect(store.offend).not.toHaveBeenCalled();
    expect(store.routeTurn).not.toHaveBeenCalled();
    expect(store.reserve).not.toHaveBeenCalled();
    expect(store.spend).toHaveBeenCalledTimes(2);
    expect(complete.mock.calls[1]![0].turn).toBe(guideTurnText({ plan: 'free', app: 'pianoconvert', lang: 'es', request: 'como descargo la partitura' }));
    expect(journal.record).toHaveBeenNthCalledWith(1, expect.objectContaining({ capability: 'score.route', result: 'route', code: 'product', turnId }));
    expect(journal.record).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ capability: 'score.guide', promptVersion: GUIDE_PROMPT_VERSION, catalogVersion: 'guide', result: 'say', code: 'galaxy+guitarconvert', answer: GUIDED.say, turnId, requestId: turnId, request: 'como descargo la partitura', usage }),
    );
  });

  it('sans guide (front d’avant) : le refus d’avant, sans infraction ni second appel', async () => {
    const { all, store, complete } = routing(answering('product'));
    expect(await scoreRoute(all, ask({ request: 'combien coûte Galaxy ?' }), 'c')).toEqual({ status: 200, body: { refuse: 'out_of_scope', quota: QUOTA } });
    expect(store.offend).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('une réponse du guide rejetée : le refus d’avant, sans infraction, le motif au journal', async () => {
    const { all, store, journal } = guiding({ calls: [], usage, text: JSON.stringify({ language: 'French', say: 'Voir www.exemple.fr', offer: 'solo', app: 'none' }) });
    expect(await scoreRoute(all, ask({ guide: true }), 'c')).toEqual({ status: 200, body: { refuse: 'out_of_scope', quota: QUOTA } });
    expect(store.offend).not.toHaveBeenCalled();
    expect(journal.record).toHaveBeenNthCalledWith(2, expect.objectContaining({ capability: 'score.guide', result: 'invalid', code: 'say_link' }));
  });

  it('une panne du guide : 503, l’erreur au journal', async () => {
    const { all, journal } = guiding(new ProviderError('overloaded', 'req_2'));
    expect(await scoreRoute(all, ask({ guide: true }), 'c')).toEqual({ status: 503, body: { error: 'assistant_unavailable' } });
    expect(journal.record).toHaveBeenNthCalledWith(2, expect.objectContaining({ capability: 'score.guide', result: 'provider_error', code: 'overloaded', providerRequestId: 'req_2', costUsd: 0 }));
  });

  it('guide vaut true ou rien', async () => {
    const { all } = deps();
    expect(await scoreRoute(all, ask({ guide: false }), 'c')).toEqual({ status: 400, body: { error: 'invalid_body' } });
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

  it('forfait épuisé : une question sur le service reçoit aussi le 402, sans aiguillage ni guide (revue du 2026-11-16)', async () => {
    const { all, store, complete } = deps();
    store.quota.mockResolvedValue({ ...QUOTA, used: 10 });
    expect(await scoreRoute(all, ask({ request: 'como descargo la partitura', guide: true }), 'c')).toEqual({ status: 402, body: { error: 'quota_exceeded', quota: { ...QUOTA, used: 10 } } });
    expect(complete).not.toHaveBeenCalled();
    expect(store.spend).not.toHaveBeenCalled();
  });

  it('forfait épuisé : 402 avant le débit et le modèle, sans réserver, journalisé', async () => {
    const { all, store, journal, complete } = deps();
    store.quota.mockResolvedValue({ ...QUOTA, used: 10 });
    expect(await scoreRoute(all, ask(), 'c')).toEqual({ status: 402, body: { error: 'quota_exceeded', quota: { ...QUOTA, used: 10 } } });
    expect(store.reserve).not.toHaveBeenCalled();
    expect(store.throttle).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(journal.recordBlocked).toHaveBeenCalledWith(expect.objectContaining({ result: 'blocked', code: 'quota_exceeded', capability: 'score.route' }));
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
