import { describe, expect, it } from 'vitest';
import { body, deps, NOW, QUOTA, REQUEST_ID, usage } from '../test/service-deps';
import { prefixOf, ProviderError, type Completion } from './anthropic';
import type { IdentityResult } from './identity';
import { instructionsFor } from './prompt';
import { ALERT_RATIO, applied, readQuota, scoreEdit } from './service';

describe('scoreEdit', () => {
  it('après une lecture de notes, le nouvel essai ne peut plus qu’écrire', async () => {
    const { all, complete } = deps();
    const commands = [{ command: 'read_notes' }];
    await scoreEdit(all, body({ retry: { commands, error: 'notes_added_to_score_now_write_them' } }), 'c');
    expect(complete).toHaveBeenCalledWith(expect.objectContaining({ forcedTool: 'write_notes' }));
    await scoreEdit(all, body({ retry: { commands, error: 'invalid_params' } }), 'c');
    expect(complete).toHaveBeenLastCalledWith(expect.objectContaining({ forcedTool: undefined }));
    await scoreEdit(all, body({ retry: { commands, error: 'write_refused_write_real_notes_that_fit_each_bar' } }), 'c');
    expect(complete).toHaveBeenLastCalledWith(expect.objectContaining({ forcedTool: 'write_notes' }));
    const filled = await scoreEdit(all, body({ retry: { commands, error: 'new_part_needs_pitched_notes_in_every_bar_not_rests' } }), 'd');
    expect(filled.status).not.toBe(400);
    expect(complete).toHaveBeenLastCalledWith(expect.objectContaining({ forcedTool: 'write_notes' }));
    const staves = await scoreEdit(all, body({ retry: { commands, error: 'new_bars_need_notes_on_every_staff_except_drums' } }), 'e');
    expect(staves.status).not.toBe(400);
    expect(complete).toHaveBeenLastCalledWith(expect.objectContaining({ forcedTool: 'write_notes' }));
  });

  it('la relance de batterie, sans commandes et la batterie ajoutée aux types : outils de batterie offerts, consigne jointe', async () => {
    const { all, complete } = deps();
    const offered = () => complete.mock.lastCall![0].tools.map(({ name }) => name);
    await scoreEdit(all, body(), 'c');
    expect(offered()).not.toContain('insert_drum');
    const retried = (error: string) => scoreEdit(all, body({ partKinds: ['piano', 'drums'], retry: { commands: [], error } }), 'c');
    expect((await retried('drum_part_can_be_added_or_answer_again')).status).toBe(200);
    expect(offered()).toContain('insert_drum');
    expect(complete.mock.lastCall![0]).toMatchObject({ forcedTool: undefined, turn: expect.stringContaining('The editor can add a drum part') });
    expect((await retried('drum_bars_added_last_turn_still_silent_insert_drum_on_them')).status).toBe(200);
    expect(complete.mock.lastCall![0]).toMatchObject({ forcedTool: undefined, turn: expect.stringContaining('silent on the bars the last turn of the history added') });
  });

  it('le modèle reçoit le catalogue de la variante D : chaque ligne de commande ne vit que dans son outil', async () => {
    const { all, complete } = deps();
    await scoreEdit(all, body(), 'c');
    const [{ catalog, tools }] = complete.mock.calls[0]!;
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) expect(catalog).not.toContain(tool.description);
  });

  it('un tour complet : prompt composé par le serveur, commandes rendues, journal et dépense', async () => {
    const { all, store, journal, complete } = deps();
    const outcome = await scoreEdit(all, body(), 'jwt=x');
    expect(outcome).toEqual({ status: 200, body: { commands: [{ command: 'set_tempo', params: { bpm: 90 } }], quota: QUOTA } });
    expect(all.identify).toHaveBeenCalledWith('jwt=x');
    expect(store.reserve).toHaveBeenCalledWith('u1', 'free', null, NOW);
    expect(store.throttle).toHaveBeenCalledWith('u1', NOW);
    // Rendre des commandes ne compte pas encore : le front règle quand la partition a vraiment changé.
    expect(store.remember).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1', plan: 'free', renewsAt: null }), { requestId: REQUEST_ID, request: 'tempo 90' }, NOW);
    expect(store.releaseSlot).toHaveBeenCalledWith('u1', null, NOW);
    expect(store.settle).not.toHaveBeenCalled();
    const request = complete.mock.calls[0]![0];
    expect(request.instructions).toBe(instructionsFor('8b3343ec'));
    expect(request.turn).toContain('<score>\ntitle: At My Worst');
    expect(request.turn.endsWith('<request>\ntempo 90\n</request>')).toBe(true);
    expect(request.tools.map((tool) => tool.name)).not.toContain('set_hihat');
    // Les têtes d’outils partagées avec d’autres combinaisons de parties passent au client, qui y pose un point de cache.
    expect(request.toolCuts?.length).toBeGreaterThan(0);
    const cost = (600 * 0.1 + 2300 * 0.01 + 150 * 0.5) / 1e6;
    expect(journal.record).toHaveBeenCalledWith({
      at: NOW,
      userId: 'u1',
      requestId: REQUEST_ID,
      history: 0,
      plan: 'free',
      catalogVersion: '8b3343ec',
      model: 'claude-haiku-5-5',
      shape: { measures: 65, parts: ['gtrA'], selection: { notes: 3, measures: 1 }, notesSent: 0 },
      latencyMs: 250,
      request: 'tempo 90',
      prefix: prefixOf(request),
      usage,
      costUsd: cost,
      result: 'commands',
      commands: ['set_tempo'],
      answer: '[{"command":"set_tempo","params":{"bpm":90}}]',
    });
    expect(store.spend).toHaveBeenCalledWith(cost, NOW, ALERT_RATIO * 50);
    expect(all.alert).not.toHaveBeenCalled();
  });

  it('clarify : un code au client et au journal ; refuse : son code au journal ; ni l’un ni l’autre ne compte', async () => {
    const asked = deps({ calls: [{ name: 'clarify', input: { params: { missing: 'which_part' } } }] });
    expect(await scoreEdit(asked.all, body(), 'c')).toEqual({ status: 200, body: { clarify: 'which_part', quota: QUOTA } });
    expect(asked.store.releaseSlot).toHaveBeenCalledWith('u1', null, NOW);
    expect(asked.store.remember).not.toHaveBeenCalled();
    expect(asked.journal.record).toHaveBeenCalledWith(expect.objectContaining({ result: 'clarify', code: 'which_part' }));
    const refused = deps({ calls: [{ name: 'refuse', input: { params: { reason: 'out_of_scope' } } }] });
    expect(await scoreEdit(refused.all, body({ retry: { commands: [{ command: 'set_tempo' }], error: 'invalid_params' } }), 'c')).toEqual({ status: 200, body: { refuse: 'out_of_scope', quota: QUOTA } });
    expect(refused.store.releaseSlot).toHaveBeenCalledWith('u1', null, NOW);
    expect(refused.journal.record).toHaveBeenCalledWith(expect.objectContaining({ result: 'refuse', code: 'out_of_scope', retry: 'invalid_params' }));
  });

  it('refus du modèle : hors sujet à l’écran, sa catégorie au journal (`none` sans catégorie), rien ne compte', async () => {
    const { all, store, journal, complete } = deps();
    complete.mockResolvedValueOnce({ calls: [], usage, refusal: 'cyber' }).mockResolvedValueOnce({ calls: [], usage, refusal: null });
    expect(await scoreEdit(all, body(), 'c')).toEqual({ status: 200, body: { refuse: 'out_of_scope', quota: QUOTA } });
    expect(journal.record).toHaveBeenLastCalledWith(expect.objectContaining({ result: 'refusal', code: 'cyber' }));
    await scoreEdit(all, body(), 'c');
    expect(journal.record).toHaveBeenLastCalledWith(expect.objectContaining({ result: 'refusal', code: 'none' }));
    expect(store.remember).not.toHaveBeenCalled();
    expect(store.releaseSlot).toHaveBeenCalledTimes(2);
  });

  it('une sortie refusée par le juge : le journal garde sa forme, bornée, pour la comprendre ; une sortie admise ne la garde pas', async () => {
    const bad = deps({ calls: [{ name: 'set_tempo', input: { params: { bpm: 'x'.repeat(2000) } } }] });
    expect(await scoreEdit(bad.all, body(), 'c')).toEqual({ status: 200, body: { refuse: 'not_understood', quota: QUOTA } });
    const entry = bad.journal.record.mock.calls[0]![0];
    expect(entry).toMatchObject({ result: 'invalid', calls: expect.stringContaining('"name":"set_tempo"') });
    expect(entry.calls).toHaveLength(1000);
    const good = deps({ calls: [{ name: 'clarify', input: { params: { missing: 'which_part' } } }] });
    await scoreEdit(good.all, body(), 'c');
    expect(good.journal.record.mock.calls[0]![0]).not.toHaveProperty('calls');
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
    const outcome = await scoreEdit(all, body({ retry: { commands: [{ command: 'set_tempo' }], error: 'invalid_params' } }), 'c');
    expect(outcome).toEqual({ status: 200, body: { refuse: 'unsupported', quota: await store.quota.mock.results[0]!.value } });
    expect(store.releaseRetry).toHaveBeenCalledWith('u1', REQUEST_ID);
    expect(store.releaseSlot).not.toHaveBeenCalled();
  });

  it('la longueur se compte en caractères, pas en unités UTF-16', async () => {
    const { all } = deps();
    expect((await scoreEdit(all, body({ request: '🎹'.repeat(300) }), 'c')).status).toBe(200);
    expect(await scoreEdit(all, body({ request: '🎹'.repeat(301) }), 'c')).toEqual({ status: 400, body: { error: 'invalid_body' } });
  });

  it('un front resté sur l’ancien catalogue garde sa consigne et sa réponse : question au journal, code général au client', async () => {
    const { all, journal, complete } = deps({ calls: [{ name: 'clarify', input: { params: { question: 'Quelle partie ?' } } }] });
    expect(await scoreEdit(all, body({ catalogVersion: '2e3be3ac' }), 'c')).toEqual({ status: 200, body: { clarify: 'ambiguous', quota: QUOTA } });
    expect(complete.mock.calls[0]![0].instructions).toBe(instructionsFor('2e3be3ac'));
    expect(journal.record).toHaveBeenCalledWith(expect.objectContaining({ result: 'clarify', code: 'ambiguous', question: 'Quelle partie ?' }));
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

  describe('un refus joint à une édition repart une fois au modèle', () => {
    const mixed = { calls: [{ name: 'set_tempo', input: { params: { bpm: 90 } }, id: 't' }, { name: 'refuse', input: { params: { reason: 'unsupported' } }, id: 'r' }], usage, content: [{ type: 'tool_use', id: 't' }, { type: 'tool_use', id: 'r' }] };
    const alone = { calls: [{ name: 'refuse', input: { params: { reason: 'unsupported' } }, id: 'r2' }], usage };

    it('le second tour rend le refus seul : à l’écran, coûts additionnés, premier tour au journal', async () => {
      const { all, journal, complete } = deps();
      complete.mockResolvedValueOnce(mixed).mockResolvedValueOnce(alone);
      expect(await scoreEdit(all, body(), 'c')).toEqual({ status: 200, body: { refuse: 'unsupported', quota: QUOTA } });
      expect(complete).toHaveBeenCalledTimes(2);
      const [first, second] = complete.mock.calls.map(([request]) => request);
      expect(second).toEqual({ ...first, followUp: { content: mixed.content, results: [expect.objectContaining({ tool_use_id: 't', is_error: true }), expect.objectContaining({ tool_use_id: 'r', is_error: true })] }, budgetMs: expect.any(Number) });
      expect(second!.budgetMs).toBeLessThan(30_000);
      expect(journal.record).toHaveBeenCalledWith(expect.objectContaining({ result: 'refuse', code: 'unsupported', usage: { input: 1200, cacheRead: 4600, cacheWrite: 0, output: 300 }, notAlone: expect.stringContaining('"name":"set_tempo"') }));
    });

    it('un second tour encore mêlé, ou en échec chez le fournisseur : « pas compris », sans troisième tour', async () => {
      const again = deps();
      again.complete.mockResolvedValueOnce(mixed).mockResolvedValueOnce(mixed);
      expect(await scoreEdit(again.all, body(), 'c')).toEqual({ status: 200, body: { refuse: 'not_understood', quota: QUOTA } });
      expect(again.complete).toHaveBeenCalledTimes(2);
      const failed = deps();
      failed.complete.mockResolvedValueOnce(mixed).mockRejectedValueOnce(new ProviderError('HTTP 529', 'req_9'));
      expect(await scoreEdit(failed.all, body(), 'c')).toEqual({ status: 200, body: { refuse: 'not_understood', quota: QUOTA } });
      expect(failed.journal.record).toHaveBeenCalledWith(expect.objectContaining({ result: 'invalid', usage, notAlone: expect.any(String), notAloneError: 'HTTP 529', providerRequestId: 'req_9' }));
    });

    it('compteur d’abus : une demande mixte compte selon son premier tour, quelle que soit l’issue du rejeu', async () => {
      const outOfScope = { ...mixed, calls: [mixed.calls[0]!, { name: 'refuse', input: { params: { reason: 'out_of_scope' } }, id: 'r' }] };
      const refuseAgain = { calls: [{ name: 'refuse', input: { params: { reason: 'out_of_scope' } }, id: 'r2' }], usage };
      const editAlone = { calls: [mixed.calls[0]!], usage };
      const refusal = { calls: [], usage, refusal: 'cyber' };
      const cases: [Completion, Completion | Error, number][] = [
        [outOfScope, refuseAgain, 1],
        [outOfScope, editAlone, 1],
        [outOfScope, refusal, 1],
        [outOfScope, new ProviderError('HTTP 529'), 1],
        [mixed, refuseAgain, 0],
        [mixed, refusal, 0],
      ];
      for (const [first, second, counted] of cases) {
        const run = deps();
        run.complete.mockResolvedValueOnce(first);
        if (second instanceof Error) run.complete.mockRejectedValueOnce(second);
        else run.complete.mockResolvedValueOnce(second);
        await scoreEdit(run.all, body(), 'c');
        expect(run.store.offend).toHaveBeenCalledTimes(counted);
      }
    });

    it('une autre erreur au second tour remonte', async () => {
      const { all, complete } = deps();
      complete.mockResolvedValueOnce(mixed).mockRejectedValueOnce(new Error('bug'));
      await expect(scoreEdit(all, body(), 'c')).rejects.toThrow('bug');
    });

    it('sans MIN_ATTEMPT_MS avant l’échéance, pas de second tour ; le premier tour hors sujet compte quand même', async () => {
      let clock = 0;
      const { all, complete } = deps({ clock: () => (clock += 28_000) });
      complete.mockResolvedValueOnce(mixed);
      expect((await scoreEdit(all, body(), 'c')).body).toMatchObject({ refuse: 'not_understood' });
      expect(complete).toHaveBeenCalledTimes(1);
      let late = 0;
      const outOfScope = deps({ clock: () => (late += 28_000) });
      outOfScope.complete.mockResolvedValueOnce({ ...mixed, calls: [mixed.calls[0]!, { name: 'refuse', input: { params: { reason: 'out_of_scope' } }, id: 'r' }] });
      await scoreEdit(outOfScope.all, body(), 'c');
      expect(outOfScope.store.offend).toHaveBeenCalledTimes(1);
    });

    it('un premier tour mixte sans contenu (arrêt hors tool_use) ne part pas en rejeu', async () => {
      const { all, complete } = deps();
      complete.mockResolvedValueOnce({ calls: mixed.calls, usage });
      expect((await scoreEdit(all, body(), 'c')).body).toMatchObject({ refuse: 'not_understood' });
      expect(complete).toHaveBeenCalledTimes(1);
    });
  });

  it('une erreur du fournisseur sans request_id : journalisée sans le champ', async () => {
    const { all, journal, complete } = deps();
    complete.mockRejectedValueOnce(new ProviderError('TimeoutError'));
    expect((await scoreEdit(all, body(), 'c')).status).toBe(503);
    expect(journal.record.mock.calls[0]![0]).not.toHaveProperty('providerRequestId');
  });

  it('GET quota : le compteur de la période, calé sur la recharge du HUB', async () => {
    const identity = { userId: 'u1', plan: 'solo' as const, support: false, renewsAt: '2026-11-18T09:30:00.000Z' };
    const { all, store } = deps({ identify: async () => ({ kind: 'user', identity }) });
    expect(await readQuota(all, 'c')).toEqual({ status: 200, body: QUOTA });
    expect(store.quota).toHaveBeenCalledWith('u1', 'solo', '2026-11-18T09:30:00.000Z', NOW);
  });

  it('fournisseur en échec : 503, journalisé sans coût ; une autre erreur remonte', async () => {
    const { all, store, journal, complete } = deps();
    complete.mockRejectedValueOnce(new ProviderError('HTTP 529', 'req_011'));
    expect(await scoreEdit(all, body(), 'c')).toEqual({ status: 503, body: { error: 'assistant_unavailable' } });
    expect(journal.record).toHaveBeenCalledWith(expect.objectContaining({ result: 'provider_error', code: 'HTTP 529', providerRequestId: 'req_011', prefix: expect.stringMatching(/^[0-9a-f]{12}$/), usage: null, costUsd: 0 }));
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

  it('une livraison qui compte déjà au forfait garde sa place, et la jauge rendue la compte', async () => {
    const { all, store } = deps();
    store.remember.mockResolvedValueOnce(true);
    expect(await scoreEdit(all, body(), 'c')).toEqual({ status: 200, body: { commands: [{ command: 'set_tempo', params: { bpm: 90 } }], quota: { ...QUOTA, used: QUOTA.used + 1 } } });
    expect(store.releaseSlot).not.toHaveBeenCalled();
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
