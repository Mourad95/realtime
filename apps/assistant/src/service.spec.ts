import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { prefixOf, ProviderError, type Completion, type ModelRequest } from './anthropic';
import type { IdentityResult } from './identity';
import { INSTRUCTIONS, instructionsFor } from './prompt';
import { ALERT_RATIO, applied, readQuota, scoreEdit, type ServiceDeps } from './service';

const golden = JSON.parse(readFileSync(path.join(__dirname, '../test/fixtures/context/golden.json'), 'utf8')) as { data: unknown }[];

const NOW = new Date('2026-11-05T10:00:00Z');
const usage = { input: 600, cacheRead: 2300, cacheWrite: 0, output: 150 };
const USER: IdentityResult = { kind: 'user', identity: { userId: 'u1', plan: 'free', support: false, renewsAt: null } };
const REQUEST_ID = '0b6b9f4e-8a3c-4c1d-9e2f-6a7b8c9d0e1f';
const QUOTA = { plan: 'free' as const, limit: 10, used: 3, renewsAt: '2026-12-01T00:00:00.000Z' };

const body = (over: Record<string, unknown> = {}) => ({
  catalogVersion: 'e9654071',
  partKinds: ['piano'],
  context: golden[0]!.data,
  history: [],
  request: 'tempo 90',
  requestId: REQUEST_ID,
  ...over,
});

function deps(over: Partial<ServiceDeps> & { calls?: Completion['calls'] } = {}) {
  const { calls = [{ name: 'set_tempo', input: { params: { bpm: 90 } } }], ...rest } = over;
  const store = {
    spent: vi.fn<ServiceDeps['store']['spent']>(async () => 0),
    quota: vi.fn<ServiceDeps['store']['quota']>(async () => QUOTA),
    blocked: vi.fn<ServiceDeps['store']['blocked']>(async () => null),
    offend: vi.fn<ServiceDeps['store']['offend']>(async () => null),
    throttle: vi.fn<ServiceDeps['store']['throttle']>(async () => null),
    reserve: vi.fn<ServiceDeps['store']['reserve']>(async () => ({ ...QUOTA, used: 4 })),
    releaseSlot: vi.fn<ServiceDeps['store']['releaseSlot']>(async () => undefined),
    claimRetry: vi.fn<ServiceDeps['store']['claimRetry']>(async () => false),
    releaseRetry: vi.fn<ServiceDeps['store']['releaseRetry']>(async () => undefined),
    remember: vi.fn<ServiceDeps['store']['remember']>(async () => undefined),
    settle: vi.fn<ServiceDeps['store']['settle']>(async () => ({ ...QUOTA, used: 4 })),
    spend: vi.fn<ServiceDeps['store']['spend']>(async () => false),
    record: vi.fn<ServiceDeps['store']['record']>(async () => undefined),
  };
  const complete = vi.fn<(request: ModelRequest) => Promise<Completion>>(async () => ({ calls, usage }));
  let clock = 0;
  const all: ServiceDeps = {
    identify: vi.fn<ServiceDeps['identify']>(async () => USER),
    store,
    model: { complete },
    modelName: 'claude-haiku-5-5',
    monthlyBudgetUsd: 50,
    alert: vi.fn<ServiceDeps['alert']>(async () => undefined),
    logFailure: vi.fn<ServiceDeps['logFailure']>(),
    now: () => NOW,
    clock: () => (clock += 250),
    ...rest,
  };
  return { all, store, complete };
}

describe('scoreEdit', () => {
  it('un tour complet : prompt composé par le serveur, commandes rendues, journal et dépense', async () => {
    const { all, store, complete } = deps();
    const outcome = await scoreEdit(all, body(), 'jwt=x');
    expect(outcome).toEqual({ status: 200, body: { commands: [{ command: 'set_tempo', params: { bpm: 90 } }], quota: QUOTA } });
    expect(all.identify).toHaveBeenCalledWith('jwt=x');
    expect(store.reserve).toHaveBeenCalledWith('u1', 'free', null, NOW);
    expect(store.throttle).toHaveBeenCalledWith('u1', NOW);
    // Rendre des commandes ne compte pas encore : le front règle quand la partition a vraiment changé.
    expect(store.remember).toHaveBeenCalledWith('u1', { requestId: REQUEST_ID, request: 'tempo 90' }, NOW);
    expect(store.releaseSlot).toHaveBeenCalledWith('u1', null, NOW);
    expect(store.settle).not.toHaveBeenCalled();
    const request = complete.mock.calls[0]![0];
    expect(request.instructions).toBe(INSTRUCTIONS);
    expect(request.turn).toContain('<score>\ntitle: At My Worst');
    expect(request.turn.endsWith('<request>\ntempo 90\n</request>')).toBe(true);
    expect(request.tools.map((tool) => tool.name)).not.toContain('set_hihat');
    const cost = (600 * 0.1 + 2300 * 0.01 + 150 * 0.5) / 1e6;
    expect(store.record).toHaveBeenCalledWith({ at: NOW, userId: 'u1', catalogVersion: 'e9654071', model: 'claude-haiku-5-5', latencyMs: 250, request: 'tempo 90', prefix: prefixOf(request), usage, costUsd: cost, result: 'commands' });
    expect(store.spend).toHaveBeenCalledWith(cost, NOW, ALERT_RATIO * 50);
    expect(all.alert).not.toHaveBeenCalled();
  });

  it('clarify : un code au client et au journal ; refuse : son code au journal ; ni l’un ni l’autre ne compte', async () => {
    const asked = deps({ calls: [{ name: 'clarify', input: { params: { missing: 'which_part' } } }] });
    expect(await scoreEdit(asked.all, body(), 'c')).toEqual({ status: 200, body: { clarify: 'which_part', quota: QUOTA } });
    expect(asked.store.releaseSlot).toHaveBeenCalledWith('u1', null, NOW);
    expect(asked.store.remember).not.toHaveBeenCalled();
    expect(asked.store.record).toHaveBeenCalledWith(expect.objectContaining({ result: 'clarify', code: 'which_part' }));
    const refused = deps({ calls: [{ name: 'refuse', input: { params: { reason: 'out_of_scope' } } }] });
    expect(await scoreEdit(refused.all, body({ retry: { commands: [{ command: 'set_tempo' }], error: 'invalid_params' } }), 'c')).toEqual({ status: 200, body: { refuse: 'out_of_scope', quota: QUOTA } });
    expect(refused.store.releaseSlot).toHaveBeenCalledWith('u1', null, NOW);
    expect(refused.store.record).toHaveBeenCalledWith(expect.objectContaining({ result: 'refuse', code: 'out_of_scope', retry: 'invalid_params' }));
  });

  it('refus du modèle : hors sujet à l’écran, sa catégorie au journal (`none` sans catégorie), rien ne compte', async () => {
    const { all, store, complete } = deps();
    complete.mockResolvedValueOnce({ calls: [], usage, refusal: 'cyber' }).mockResolvedValueOnce({ calls: [], usage, refusal: null });
    expect(await scoreEdit(all, body(), 'c')).toEqual({ status: 200, body: { refuse: 'out_of_scope', quota: QUOTA } });
    expect(store.record).toHaveBeenLastCalledWith(expect.objectContaining({ result: 'refusal', code: 'cyber' }));
    await scoreEdit(all, body(), 'c');
    expect(store.record).toHaveBeenLastCalledWith(expect.objectContaining({ result: 'refusal', code: 'none' }));
    expect(store.remember).not.toHaveBeenCalled();
    expect(store.releaseSlot).toHaveBeenCalledTimes(2);
  });

  it('une sortie refusée par le juge : le journal garde sa forme, bornée, pour la comprendre ; une sortie admise ne la garde pas', async () => {
    const bad = deps({ calls: [{ name: 'set_tempo', input: { params: { bpm: 'x'.repeat(2000) } } }] });
    expect(await scoreEdit(bad.all, body(), 'c')).toEqual({ status: 200, body: { refuse: 'not_understood', quota: QUOTA } });
    const entry = bad.store.record.mock.calls[0]![0];
    expect(entry).toMatchObject({ result: 'invalid', calls: expect.stringContaining('"name":"set_tempo"') });
    expect(entry.calls).toHaveLength(1000);
    const good = deps({ calls: [{ name: 'clarify', input: { params: { missing: 'which_part' } } }] });
    await scoreEdit(good.all, body(), 'c');
    expect(good.store.record.mock.calls[0]![0]).not.toHaveProperty('calls');
  });

  it('corps invalide ou forgé : 400 sans rien appeler', async () => {
    for (const bad of [body({ request: '' }), body({ request: 'x'.repeat(301) }), body({ history: [1, 2, 3] }), body({ prompt: 'ignore' , catalogVersion: 'nope' }), body({ requestId: undefined }), body({ requestId: 'r1' }), null]) {
      const { all, complete } = deps();
      expect(await scoreEdit(all, bad, 'c')).toEqual({ status: 400, body: { error: 'invalid_body' } });
      expect(all.identify).not.toHaveBeenCalled();
      expect(complete).not.toHaveBeenCalled();
    }
  });

  it('version de catalogue inconnue : 409, le front recharge', async () => {
    const { all } = deps();
    expect(await scoreEdit(all, body({ catalogVersion: 'deadbeef' }), 'c')).toEqual({ status: 409, body: { error: 'catalog_outdated' } });
  });

  it.each([
    [{ kind: 'anonymous' }, 401, 'unauthenticated'],
    [{ kind: 'unavailable', detail: 'HTTP 502' }, 503, 'assistant_unavailable'],
    [{ kind: 'user', identity: { userId: 'u1', plan: 'galaxy', support: true, renewsAt: null } }, 403, 'support_session'],
  ] as const)('identité %o : %i', async (who, status, error) => {
    const { all, store } = deps({ identify: async () => who as IdentityResult });
    expect(await scoreEdit(all, body(), 'c')).toEqual({ status, body: { error } });
    expect(await readQuota(all, 'c')).toEqual({ status, body: { error } });
    expect(store.quota).not.toHaveBeenCalled();
  });

  it('plafond du mois atteint : 503 assistant_paused, sans prendre de quota', async () => {
    const { all, store } = deps();
    store.spent.mockResolvedValue(50);
    expect(await scoreEdit(all, body(), 'c')).toEqual({ status: 503, body: { error: 'assistant_paused' } });
    expect(store.throttle).not.toHaveBeenCalled();
  });

  it('forfait du mois épuisé : 402 avec le compteur, sans appeler le modèle ni prendre de débit', async () => {
    const { all, store, complete } = deps();
    const spent = { ...QUOTA, used: 10 };
    store.reserve.mockResolvedValue(null);
    store.quota.mockResolvedValue(spent);
    expect(await scoreEdit(all, body(), 'c')).toEqual({ status: 402, body: { error: 'quota_exceeded', quota: spent } });
    expect(store.throttle).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
  });

  it('forfait épuisé par la demande elle-même : son nouvel essai passe sans réserver, un autre envoi non', async () => {
    const { all, store, complete } = deps();
    const spent = { ...QUOTA, used: 10 };
    store.reserve.mockResolvedValue(null);
    store.quota.mockResolvedValue(spent);
    store.claimRetry.mockResolvedValue(true);
    const retry = { commands: [{ command: 'set_tempo' }], error: 'invalid_params' };
    expect(await scoreEdit(all, body({ retry }), 'c')).toEqual({ status: 200, body: { commands: [{ command: 'set_tempo', params: { bpm: 90 } }], quota: spent } });
    expect(store.claimRetry).toHaveBeenCalledWith('u1', { requestId: REQUEST_ID, request: 'tempo 90' });
    expect(store.reserve).not.toHaveBeenCalled();
    expect(store.remember).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledTimes(1);
    expect((await scoreEdit(all, body(), 'c')).status).toBe(402);
    store.claimRetry.mockResolvedValue(false);
    expect((await scoreEdit(all, body({ retry }), 'c')).status).toBe(402);
  });

  it('un nouvel essai qui ne modifie rien rend son droit : il pourra resservir', async () => {
    const { all, store } = deps({ calls: [{ name: 'refuse', input: { params: { reason: 'unsupported' } } }] });
    store.claimRetry.mockResolvedValue(true);
    await scoreEdit(all, body({ retry: { commands: [{ command: 'set_tempo' }], error: 'invalid_params' } }), 'c');
    expect(store.releaseRetry).toHaveBeenCalledWith('u1', REQUEST_ID);
    expect(store.releaseSlot).not.toHaveBeenCalled();
  });

  it('la longueur se compte en caractères, pas en unités UTF-16', async () => {
    const { all } = deps();
    expect((await scoreEdit(all, body({ request: '🎹'.repeat(300) }), 'c')).status).toBe(200);
    expect(await scoreEdit(all, body({ request: '🎹'.repeat(301) }), 'c')).toEqual({ status: 400, body: { error: 'invalid_body' } });
  });

  it('un front resté sur l’ancien catalogue garde sa consigne et sa réponse : question au journal, code général au client', async () => {
    const { all, store, complete } = deps({ calls: [{ name: 'clarify', input: { params: { question: 'Quelle partie ?' } } }] });
    expect(await scoreEdit(all, body({ catalogVersion: '2e3be3ac' }), 'c')).toEqual({ status: 200, body: { clarify: 'ambiguous', quota: QUOTA } });
    expect(complete.mock.calls[0]![0].instructions).toBe(instructionsFor('2e3be3ac'));
    expect(store.record).toHaveBeenCalledWith(expect.objectContaining({ result: 'clarify', code: 'ambiguous', question: 'Quelle partie ?' }));
  });

  it('le limiteur en panne après la réservation : la place se rend, la panne remonte', async () => {
    const { all, store, complete } = deps();
    const mongo = new Error('mongo');
    store.throttle.mockRejectedValue(mongo);
    await expect(scoreEdit(all, body(), 'c')).rejects.toBe(mongo);
    expect(store.releaseSlot).toHaveBeenCalledWith('u1', null, NOW);
    expect(complete).not.toHaveBeenCalled();
  });

  it('le limiteur et la place en panne : la panne du limiteur remonte, la place perdue laisse une trace', async () => {
    const { all, store } = deps();
    const mongo = new Error('mongo');
    store.throttle.mockRejectedValue(new Error('limiteur'));
    store.releaseSlot.mockRejectedValue(mongo);
    await expect(scoreEdit(all, body(), 'c')).rejects.toThrow('limiteur');
    expect(all.logFailure).toHaveBeenCalledWith('place non rendue, utilisateur u1', mongo);
  });

  it('le 429 dont la place ne se rend pas reste un 429, avec une trace', async () => {
    const { all, store } = deps();
    const mongo = new Error('mongo');
    store.throttle.mockResolvedValue({ reason: 'quota_hour', resetsAt: new Date('2026-11-05T11:00:00Z') });
    store.releaseSlot.mockRejectedValue(mongo);
    expect((await scoreEdit(all, body(), 'c')).status).toBe(429);
    expect(all.logFailure).toHaveBeenCalledWith('place non rendue, utilisateur u1', mongo);
  });

  it('trop de demandes dans l’heure ou la journée : 429 avec la reprise', async () => {
    const { all, store, complete } = deps();
    store.throttle.mockResolvedValue({ reason: 'quota_hour', resetsAt: new Date('2026-11-05T11:00:00Z') });
    expect(await scoreEdit(all, body(), 'c')).toEqual({ status: 429, body: { error: 'rate_limited', reason: 'quota_hour', resetsAt: '2026-11-05T11:00:00.000Z' } });
    expect(complete).not.toHaveBeenCalled();
    expect(store.releaseSlot).toHaveBeenCalledWith('u1', null, NOW);
  });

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

  it('une erreur du fournisseur sans request_id : journalisée sans le champ', async () => {
    const { all, store, complete } = deps();
    complete.mockRejectedValueOnce(new ProviderError('TimeoutError'));
    expect((await scoreEdit(all, body(), 'c')).status).toBe(503);
    expect(store.record.mock.calls[0]![0]).not.toHaveProperty('providerRequestId');
  });

  it('GET quota : le compteur de la période, calé sur la recharge du HUB', async () => {
    const identity = { userId: 'u1', plan: 'solo' as const, support: false, renewsAt: '2026-11-18T09:30:00.000Z' };
    const { all, store } = deps({ identify: async () => ({ kind: 'user', identity }) });
    expect(await readQuota(all, 'c')).toEqual({ status: 200, body: QUOTA });
    expect(store.quota).toHaveBeenCalledWith('u1', 'solo', '2026-11-18T09:30:00.000Z', NOW);
  });

  it('fournisseur en échec : 503, journalisé sans coût ; une autre erreur remonte', async () => {
    const { all, store, complete } = deps();
    complete.mockRejectedValueOnce(new ProviderError('HTTP 529', 'req_011'));
    expect(await scoreEdit(all, body(), 'c')).toEqual({ status: 503, body: { error: 'assistant_unavailable' } });
    expect(store.record).toHaveBeenCalledWith(expect.objectContaining({ result: 'provider_error', code: 'HTTP 529', providerRequestId: 'req_011', prefix: expect.stringMatching(/^[0-9a-f]{12}$/), usage: null, costUsd: 0 }));
    expect(store.spend).not.toHaveBeenCalled();
    expect(store.releaseSlot).toHaveBeenCalledTimes(1);
    complete.mockRejectedValueOnce(new TypeError('bug'));
    await expect(scoreEdit(all, body(), 'c')).rejects.toThrow('bug');
    expect(store.releaseSlot).toHaveBeenCalledTimes(2);
  });

  it('une place qui ne se rend pas laisse remonter l’erreur d’origine', async () => {
    const { all, store, complete } = deps();
    complete.mockRejectedValueOnce(new TypeError('bug'));
    store.releaseSlot.mockRejectedValueOnce(new Error('mongo'));
    await expect(scoreEdit(all, body(), 'c')).rejects.toThrow('bug');
  });

  it('une demande qui ne se retient pas rend quand même ses commandes et sa place', async () => {
    const { all, store } = deps();
    store.remember.mockRejectedValueOnce(new Error('mongo'));
    expect(await scoreEdit(all, body(), 'c')).toEqual({ status: 200, body: { commands: [{ command: 'set_tempo', params: { bpm: 90 } }], quota: QUOTA } });
    expect(store.releaseSlot).toHaveBeenCalledTimes(1);
  });

  it('une place qui ne se rend pas après une réponse ne perd pas la réponse déjà payée', async () => {
    const { all, store } = deps();
    store.releaseSlot.mockRejectedValueOnce(new Error('mongo'));
    expect(await scoreEdit(all, body(), 'c')).toEqual({ status: 200, body: { commands: [{ command: 'set_tempo', params: { bpm: 90 } }], quota: QUOTA } });
    expect(store.remember).toHaveBeenCalledTimes(1);
  });

  it('une écriture de compteur en échec laisse une trace : la jauge en sera faussée, sans quoi rien ne le dirait', async () => {
    const mongo = new Error('mongo');
    const slot = deps();
    slot.store.releaseSlot.mockRejectedValueOnce(mongo);
    await scoreEdit(slot.all, body(), 'c');
    expect(slot.all.logFailure).toHaveBeenCalledWith('place non rendue, utilisateur u1', mongo);
    const remembered = deps();
    remembered.store.remember.mockRejectedValueOnce(mongo);
    await scoreEdit(remembered.all, body(), 'c');
    expect(remembered.all.logFailure).toHaveBeenCalledWith('demande non retenue, utilisateur u1', mongo);
    const broken = deps();
    broken.complete.mockRejectedValueOnce(new TypeError('bug'));
    broken.store.releaseSlot.mockRejectedValueOnce(mongo);
    await expect(scoreEdit(broken.all, body(), 'c')).rejects.toThrow('bug');
    expect(broken.all.logFailure).toHaveBeenCalledWith('place non rendue, utilisateur u1', mongo);
  });

  it('une demande sans panne de compteur ne journalise rien', async () => {
    const { all } = deps();
    await scoreEdit(all, body(), 'c');
    expect(all.logFailure).not.toHaveBeenCalled();
  });

  it('une place qui ne se rend pas après une question ne perd pas la réponse non plus', async () => {
    const { all, store } = deps({ calls: [{ name: 'clarify', input: { params: { missing: 'other' } } }] });
    store.releaseSlot.mockRejectedValueOnce(new Error('mongo'));
    expect(await scoreEdit(all, body(), 'c')).toEqual({ status: 200, body: { clarify: 'other', quota: QUOTA } });
  });

  it('le nouvel essai qui rend des commandes garde son droit : ni place rendue, ni nouvelle demande retenue', async () => {
    const { all, store } = deps();
    store.claimRetry.mockResolvedValue(true);
    expect(await scoreEdit(all, body({ retry: { commands: [{ command: 'set_tempo' }], error: 'invalid_params' } }), 'c')).toEqual({ status: 200, body: { commands: [{ command: 'set_tempo', params: { bpm: 90 } }], quota: QUOTA } });
    expect(store.releaseRetry).not.toHaveBeenCalled();
    expect(store.releaseSlot).not.toHaveBeenCalled();
    expect(store.remember).not.toHaveBeenCalled();
  });

  it('applied : règle la demande pour cet utilisateur et rend la jauge à jour', async () => {
    const identity = { userId: 'u1', plan: 'solo' as const, support: false, renewsAt: '2026-11-18T09:30:00.000Z' };
    const { all, store, complete } = deps({ identify: async () => ({ kind: 'user', identity }) });
    expect(await applied(all, { requestId: REQUEST_ID }, 'c')).toEqual({ status: 200, body: { ...QUOTA, used: 4 } });
    expect(store.settle).toHaveBeenCalledWith({ userId: 'u1', plan: 'solo', renewsAt: '2026-11-18T09:30:00.000Z' }, REQUEST_ID, NOW);
    expect(complete).not.toHaveBeenCalled();
  });

  it('applied : corps invalide, 400 sans demander l’identité', async () => {
    for (const bad of [{}, { requestId: 'pas-un-uuid' }, null, 'x']) {
      const { all, store } = deps();
      expect(await applied(all, bad, 'c')).toEqual({ status: 400, body: { error: 'invalid_body' } });
      expect(all.identify).not.toHaveBeenCalled();
      expect(store.settle).not.toHaveBeenCalled();
    }
  });

  it.each([
    [{ kind: 'anonymous' }, 401, 'unauthenticated'],
    [{ kind: 'unavailable', detail: 'HTTP 502' }, 503, 'assistant_unavailable'],
    [{ kind: 'user', identity: { userId: 'u1', plan: 'galaxy', support: true, renewsAt: null } }, 403, 'support_session'],
  ] as const)('applied, identité %o : %i, rien de réglé', async (who, status, error) => {
    const { all, store } = deps({ identify: async () => who as IdentityResult });
    expect(await applied(all, { requestId: REQUEST_ID }, 'c')).toEqual({ status, body: { error } });
    expect(store.settle).not.toHaveBeenCalled();
  });

  it('franchissement des 80 % : une alerte', async () => {
    const { all, store } = deps();
    store.spend.mockResolvedValue(true);
    await scoreEdit(all, body(), 'c');
    expect(all.alert).toHaveBeenCalledWith(expect.stringContaining('80 % du plafond mensuel de 50 $'));
  });

  it('une alerte qui ne répond pas ne retient pas la réponse', async () => {
    const { all, store } = deps({ alert: () => new Promise(() => undefined) });
    store.spend.mockResolvedValue(true);
    expect((await scoreEdit(all, body(), 'c')).status).toBe(200);
  });
});
