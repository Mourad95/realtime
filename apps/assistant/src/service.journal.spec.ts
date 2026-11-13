import { describe, expect, it, vi } from 'vitest';
import { body, deps, NOW, QUOTA, REQUEST_ID } from '../test/service-deps';
import { costUsd, ProviderError } from './anthropic';
import { applied, scoreEdit, undone, type UndoneDeps } from './service';

const MODEL = 'claude-haiku-5-5';
const USAGE = { input: 1, cacheRead: 0, cacheWrite: 0, output: 1 };

const CONVERSATION = '6f1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f';

/** Les dépendances de `undone` : celles du service et l'historique des conversations. */
function undoneDeps(over: Parameters<typeof deps>[0] = {}) {
  const made = deps(over);
  const conversations = { markUndone: vi.fn<UndoneDeps['conversations']['markUndone']>(async () => undefined) };
  return { ...made, conversations, all: { ...made.all, conversations } };
}

describe('journal des tours', () => {
  it('la conversation, la langue, l’app et l’historique envoyé accompagnent la demande', async () => {
    const { all, journal } = deps();
    const history = [{ request: 'tempo 80', commands: [{ command: 'set_tempo', params: { bpm: 80 } }] }];
    await scoreEdit(all, body({ conversationId: CONVERSATION, lang: 'pt', app: 'guitarconvert', history }), 'c');
    expect(journal.record).toHaveBeenCalledWith(expect.objectContaining({ conversationId: CONVERSATION, lang: 'pt', app: 'guitarconvert', history: 1, plan: 'free' }));
  });

  it('une demande mixte : <mixed> part au modèle et se journalise ; sans elle, ni l’un ni l’autre', async () => {
    const { all, journal, complete } = deps();
    await scoreEdit(all, body({ mixed: true }), 'c');
    expect(complete.mock.lastCall![0].turn).toContain('<mixed>');
    expect(journal.record.mock.calls[0]?.[0]).toMatchObject({ mixed: true });
    await scoreEdit(all, body(), 'c');
    expect(complete.mock.lastCall![0].turn).not.toContain('<mixed>');
    expect(journal.record.mock.calls[1]?.[0]).not.toHaveProperty('mixed');
    expect(await scoreEdit(all, body({ mixed: false }), 'c')).toMatchObject({ status: 400 });
  });

  it('servi par la clé de secours : le journal en garde le coût, pour le rapprocher de la bonne organisation Console', async () => {
    const { all, journal, complete } = deps();
    await scoreEdit(all, body(), 'c');
    expect(journal.record.mock.calls[0]?.[0]).not.toHaveProperty('fallbackCostUsd');
    complete.mockResolvedValueOnce({ calls: [{ name: 'set_tempo', input: { bpm: 90 } }], usage: USAGE, fallbackKey: true });
    await scoreEdit(all, body(), 'c');
    expect(journal.record.mock.calls[1]?.[0]).toMatchObject({ costUsd: costUsd(MODEL, USAGE), fallbackCostUsd: costUsd(MODEL, USAGE) });
  });

  it('une demande à deux tours sur deux clés : seule la part du tour servi par la clé de secours lui revient', async () => {
    const mixed = { calls: [{ name: 'set_tempo', input: { params: { bpm: 90 } }, id: 't' }, { name: 'refuse', input: { params: { reason: 'unsupported' } }, id: 'r' }], usage: USAGE, content: [{ type: 'tool_use', id: 't' }, { type: 'tool_use', id: 'r' }] };
    const alone = { calls: [{ name: 'refuse', input: { params: { reason: 'unsupported' } }, id: 'r2' }], usage: USAGE };
    const total = costUsd(MODEL, { input: 2, cacheRead: 0, cacheWrite: 0, output: 2 });
    for (const [first, second] of [[mixed, { ...alone, fallbackKey: true as const }], [{ ...mixed, fallbackKey: true as const }, alone]]) {
      const { all, journal, complete } = deps();
      complete.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
      await scoreEdit(all, body(), 'c');
      expect(journal.record.mock.calls[0]?.[0]).toMatchObject({ costUsd: total, fallbackCostUsd: costUsd(MODEL, USAGE) });
    }
  });

  it('une demande à deux tours de 60 000 jetons de prompt chacun : chaque tour reste au prix court, l’usage journalisé est leur somme', async () => {
    const large = { input: 1_000, cacheRead: 59_000, cacheWrite: 0, output: 100 };
    const mixed = { calls: [{ name: 'set_tempo', input: { params: { bpm: 90 } }, id: 't' }, { name: 'refuse', input: { params: { reason: 'unsupported' } }, id: 'r' }], usage: large, content: [{ type: 'tool_use', id: 't' }, { type: 'tool_use', id: 'r' }] };
    const alone = { calls: [{ name: 'refuse', input: { params: { reason: 'unsupported' } }, id: 'r2' }], usage: large };
    const { all, journal, complete } = deps();
    complete.mockResolvedValueOnce(mixed).mockResolvedValueOnce(alone);
    await scoreEdit(all, body(), 'c');
    expect(journal.record.mock.calls[0]?.[0]).toMatchObject({ usage: { input: 2_000, cacheRead: 118_000, cacheWrite: 0, output: 200 }, costUsd: 2 * costUsd(MODEL, large) });
  });

  it('un tour de plus de 100 000 jetons de prompt et un tour court sur deux clés : seul le long passe au prix long, et le secours ne reçoit que la part de son tour', async () => {
    const long = { input: 90_000, cacheRead: 20_000, cacheWrite: 0, output: 150 };
    const mixed = { calls: [{ name: 'set_tempo', input: { params: { bpm: 90 } }, id: 't' }, { name: 'refuse', input: { params: { reason: 'unsupported' } }, id: 'r' }], usage: long, content: [{ type: 'tool_use', id: 't' }, { type: 'tool_use', id: 'r' }] };
    const alone = { calls: [{ name: 'refuse', input: { params: { reason: 'unsupported' } }, id: 'r2' }], usage: USAGE };
    const LONG = 0.046375; // 90 000 × 0,50 + 20 000 × 0,05 + 150 × 2,50, par million
    const SHORT = 0.0000006; // 1 × 0,10 + 1 × 0,50, par million
    for (const { first, second, fallback } of [
      { first: { ...mixed, fallbackKey: true as const }, second: alone, fallback: LONG },
      { first: mixed, second: { ...alone, fallbackKey: true as const }, fallback: SHORT },
    ]) {
      const { all, journal, complete } = deps();
      complete.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
      await scoreEdit(all, body(), 'c');
      expect(journal.record.mock.calls[0]?.[0]).toMatchObject({ costUsd: expect.closeTo(LONG + SHORT, 12), fallbackCostUsd: expect.closeTo(fallback, 12) });
    }
  });

  it('le second tour en échec : le premier, servi par la clé de secours, reste la réponse et toute sa part lui revient', async () => {
    const mixed = { calls: [{ name: 'set_tempo', input: { params: { bpm: 90 } }, id: 't' }, { name: 'refuse', input: { params: { reason: 'unsupported' } }, id: 'r' }], usage: USAGE, content: [{ type: 'tool_use', id: 't' }, { type: 'tool_use', id: 'r' }], fallbackKey: true as const };
    const { all, journal, complete } = deps();
    complete.mockResolvedValueOnce(mixed).mockRejectedValueOnce(new ProviderError('HTTP 529', 'req_9'));
    await scoreEdit(all, body(), 'c');
    expect(journal.record.mock.calls[0]?.[0]).toMatchObject({ notAloneError: 'HTTP 529', costUsd: costUsd(MODEL, USAGE), fallbackCostUsd: costUsd(MODEL, USAGE) });
  });

  it('sans ces champs, rien d’inventé ; mal formés, la demande est refusée', async () => {
    const { all, journal } = deps();
    await scoreEdit(all, body(), 'c');
    const entry = journal.record.mock.calls[0]![0];
    for (const field of ['conversationId', 'lang', 'app', 'code', 'retry']) expect(entry).not.toHaveProperty(field);
    for (const bad of [{ conversationId: 'c1' }, { lang: 'français' }, { app: 'Guitar Convert' }, { app: 'x'.repeat(33) }]) {
      expect(await scoreEdit(all, body(bad), 'c')).toEqual({ status: 400, body: { error: 'invalid_body' } });
    }
    expect(await scoreEdit(all, body({ lang: 'zh-Hant' }), 'c')).toMatchObject({ status: 200 });
  });

  it('refusée avant le modèle (plafond, forfait, débit, compte bloqué) : un tour « blocked » sans coût, sa raison en code', async () => {
    const blocked = { result: 'blocked', usage: null, costUsd: 0, latencyMs: 0, requestId: REQUEST_ID, request: 'tempo 90', plan: 'free' };
    const paused = deps();
    paused.store.spent.mockResolvedValue(50);
    expect(await scoreEdit(paused.all, body(), 'c')).toMatchObject({ status: 503 });
    expect(paused.journal.recordBlocked).toHaveBeenCalledWith(expect.objectContaining({ ...blocked, code: 'assistant_paused', at: NOW }));
    const spent = deps();
    spent.store.reserve.mockResolvedValue(null);
    expect(await scoreEdit(spent.all, body(), 'c')).toMatchObject({ status: 402 });
    expect(spent.journal.recordBlocked).toHaveBeenCalledWith(expect.objectContaining({ ...blocked, code: 'quota_exceeded' }));
    const fast = deps();
    fast.store.throttle.mockResolvedValue({ reason: 'quota_hour', resetsAt: NOW });
    expect(await scoreEdit(fast.all, body(), 'c')).toMatchObject({ status: 429 });
    expect(fast.journal.recordBlocked).toHaveBeenCalledWith(expect.objectContaining({ ...blocked, code: 'quota_hour' }));
    const abuser = deps();
    abuser.store.blocked.mockResolvedValue({ reason: 'abuse', resetsAt: NOW });
    expect(await scoreEdit(abuser.all, body(), 'c')).toMatchObject({ status: 429, body: { reason: 'abuse' } });
    expect(abuser.journal.recordBlocked).toHaveBeenCalledWith(expect.objectContaining({ ...blocked, code: 'abuse' }));
    expect(abuser.store.reserve).not.toHaveBeenCalled();
    for (const { complete, journal } of [paused, spent, fast, abuser]) {
      expect(complete).not.toHaveBeenCalled();
      expect(journal.record).not.toHaveBeenCalled();
    }
  });

  it('refusée sans identité ni catalogue : rien au journal, personne à qui l’attribuer', async () => {
    const { all, journal } = deps({ identify: async () => ({ kind: 'anonymous' }) });
    expect(await scoreEdit(all, body(), 'c')).toMatchObject({ status: 401 });
    expect(await scoreEdit(all, body({ catalogVersion: '00000000' }), 'c')).toMatchObject({ status: 409 });
    expect(journal.record).not.toHaveBeenCalled();
    expect(journal.recordBlocked).not.toHaveBeenCalled();
  });

  it('un journal en panne sur un refus ne change pas la réponse : la panne se trace', async () => {
    const { all, store, journal } = deps();
    store.spent.mockResolvedValue(50);
    journal.recordBlocked.mockRejectedValue(new Error('mongo'));
    expect(await scoreEdit(all, body(), 'c')).toEqual({ status: 503, body: { error: 'assistant_paused' } });
    expect(all.logFailure).toHaveBeenCalledWith('tour non journalisé, utilisateur u1', expect.any(Error));
  });
});

describe('appliquée, annulée', () => {
  it('appliquée : le tour est marqué, le forfait rendu ; un marquage en panne se trace sans rien changer', async () => {
    const { all, journal } = deps();
    expect(await applied(all, { requestId: REQUEST_ID }, 'c')).toEqual({ status: 200, body: { ...QUOTA, used: 4 } });
    expect(journal.mark).toHaveBeenCalledWith('u1', REQUEST_ID, 'appliedAt', NOW);
    journal.mark.mockRejectedValue(new Error('mongo'));
    expect(await applied(all, { requestId: REQUEST_ID }, 'c')).toMatchObject({ status: 200 });
    expect(all.logFailure).toHaveBeenCalledWith('tour non marqué, utilisateur u1', expect.any(Error));
  });

  it('annulée : le tour est marqué, la réponse de l’historique passe en « Annulée », le forfait ne bouge pas', async () => {
    const { all, store, journal, conversations } = undoneDeps();
    expect(await undone(all, { requestId: REQUEST_ID }, 'c')).toEqual({ status: 200, body: {} });
    expect(journal.mark).toHaveBeenCalledWith('u1', REQUEST_ID, 'undoneAt', NOW);
    expect(conversations.markUndone).toHaveBeenCalledWith('u1', REQUEST_ID);
    expect(store.settle).not.toHaveBeenCalled();
  });

  it('annulée : un historique injoignable se journalise sans faire échouer la route', async () => {
    const { all, conversations } = undoneDeps();
    conversations.markUndone.mockRejectedValue(new Error('mongo'));
    expect(await undone(all, { requestId: REQUEST_ID }, 'c')).toEqual({ status: 200, body: {} });
    expect(all.logFailure).toHaveBeenCalledWith('conversation non marquée, utilisateur u1', expect.any(Error));
  });

  it('annulée, refusée comme appliquée : corps invalide, anonyme, session de support', async () => {
    const { all, journal, conversations } = undoneDeps();
    expect(await undone(all, { requestId: 'r1' }, 'c')).toEqual({ status: 400, body: { error: 'invalid_body' } });
    const anonymous = undoneDeps({ identify: async () => ({ kind: 'anonymous' }) });
    expect(await undone(anonymous.all, { requestId: REQUEST_ID }, undefined)).toEqual({ status: 401, body: { error: 'unauthenticated' } });
    const support = undoneDeps({ identify: async () => ({ kind: 'user', identity: { userId: 'u1', plan: 'free', support: true, renewsAt: null } }) });
    expect(await undone(support.all, { requestId: REQUEST_ID }, 'c')).toEqual({ status: 403, body: { error: 'support_session' } });
    for (const one of [journal, anonymous.journal, support.journal]) expect(one.mark).not.toHaveBeenCalled();
    for (const one of [conversations, anonymous.conversations, support.conversations]) expect(one.markUndone).not.toHaveBeenCalled();
  });
});
