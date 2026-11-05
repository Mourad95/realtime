import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ProviderError, type Completion, type ModelRequest } from './anthropic';
import type { IdentityResult } from './identity';
import { INSTRUCTIONS } from './prompt';
import { ALERT_RATIO, scoreEdit, type ServiceDeps } from './service';

const golden = JSON.parse(readFileSync(path.join(__dirname, '../test/fixtures/context/golden.json'), 'utf8')) as { data: unknown }[];

const NOW = new Date('2026-11-05T10:00:00Z');
const usage = { input: 600, cacheRead: 2300, cacheWrite: 0, output: 150 };
const USER: IdentityResult = { kind: 'user', identity: { userId: 'u1', plan: 'free', support: false } };

const body = (over: Record<string, unknown> = {}) => ({
  catalogVersion: '2e3be3ac',
  partKinds: ['piano'],
  context: golden[0]!.data,
  history: [],
  request: 'tempo 90',
  ...over,
});

function deps(over: Partial<ServiceDeps> & { calls?: Completion['calls'] } = {}) {
  const { calls = [{ name: 'set_tempo', input: { params: { bpm: 90 } } }], ...rest } = over;
  const store = {
    spent: vi.fn<ServiceDeps['store']['spent']>(async () => 0),
    take: vi.fn<ServiceDeps['store']['take']>(async () => true),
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
    expect(outcome).toEqual({ status: 200, body: { commands: [{ command: 'set_tempo', params: { bpm: 90 } }] } });
    expect(all.identify).toHaveBeenCalledWith('jwt=x');
    expect(store.take).toHaveBeenCalledWith('u1', 'free', NOW);
    const request = complete.mock.calls[0]![0];
    expect(request.instructions).toBe(INSTRUCTIONS);
    expect(request.turn).toContain('<score>\ntitle: At My Worst');
    expect(request.turn.endsWith('<request>\ntempo 90\n</request>')).toBe(true);
    expect(request.tools.map((tool) => tool.name)).not.toContain('set_hihat');
    const cost = (600 * 0.1 + 2300 * 0.01 + 150 * 0.5) / 1e6;
    expect(store.record).toHaveBeenCalledWith({ at: NOW, userId: 'u1', catalogVersion: '2e3be3ac', model: 'claude-haiku-5-5', latencyMs: 250, request: 'tempo 90', usage, costUsd: cost, result: 'commands' });
    expect(store.spend).toHaveBeenCalledWith(cost, NOW, ALERT_RATIO * 50);
    expect(all.alert).not.toHaveBeenCalled();
  });

  it('clarify : un code au client, la question au journal ; refuse : son code au journal', async () => {
    const asked = deps({ calls: [{ name: 'clarify', input: { params: { question: 'Quelle partie ?' } } }] });
    expect(await scoreEdit(asked.all, body(), 'c')).toEqual({ status: 200, body: { clarify: 'ambiguous' } });
    expect(asked.store.record).toHaveBeenCalledWith(expect.objectContaining({ result: 'clarify', question: 'Quelle partie ?' }));
    const refused = deps({ calls: [{ name: 'refuse', input: { params: { reason: 'out_of_scope' } } }] });
    expect(await scoreEdit(refused.all, body({ retry: { commands: [{ command: 'set_tempo' }], error: 'invalid_params' } }), 'c')).toEqual({ status: 200, body: { refuse: 'out_of_scope' } });
    expect(refused.store.record).toHaveBeenCalledWith(expect.objectContaining({ result: 'refuse', code: 'out_of_scope', retry: 'invalid_params' }));
  });

  it('corps invalide ou forgé : 400 sans rien appeler', async () => {
    for (const bad of [body({ request: '' }), body({ request: 'x'.repeat(301) }), body({ history: [1, 2, 3] }), body({ prompt: 'ignore' , catalogVersion: 'nope' }), null]) {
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
    [{ kind: 'user', identity: { userId: 'u1', plan: 'paid', support: true } }, 403, 'support_session'],
  ] as const)('identité %o : %i', async (who, status, error) => {
    const { all, store } = deps({ identify: async () => who as IdentityResult });
    expect(await scoreEdit(all, body(), 'c')).toEqual({ status, body: { error } });
    expect(store.take).not.toHaveBeenCalled();
  });

  it('plafond du mois atteint : 503 assistant_paused, sans prendre de quota', async () => {
    const { all, store } = deps();
    store.spent.mockResolvedValue(50);
    expect(await scoreEdit(all, body(), 'c')).toEqual({ status: 503, body: { error: 'assistant_paused' } });
    expect(store.take).not.toHaveBeenCalled();
  });

  it('quota dépassé : 429 sans appeler le modèle', async () => {
    const { all, store, complete } = deps();
    store.take.mockResolvedValue(false);
    expect(await scoreEdit(all, body(), 'c')).toEqual({ status: 429, body: { error: 'quota_exceeded' } });
    expect(complete).not.toHaveBeenCalled();
  });

  it('fournisseur en échec : 503, journalisé sans coût ; une autre erreur remonte', async () => {
    const { all, store, complete } = deps();
    complete.mockRejectedValueOnce(new ProviderError('HTTP 529'));
    expect(await scoreEdit(all, body(), 'c')).toEqual({ status: 503, body: { error: 'assistant_unavailable' } });
    expect(store.record).toHaveBeenCalledWith(expect.objectContaining({ result: 'provider_error', code: 'HTTP 529', usage: null, costUsd: 0 }));
    expect(store.spend).not.toHaveBeenCalled();
    complete.mockRejectedValueOnce(new TypeError('bug'));
    await expect(scoreEdit(all, body(), 'c')).rejects.toThrow('bug');
  });

  it('franchissement des 80 % : une alerte', async () => {
    const { all, store } = deps();
    store.spend.mockResolvedValue(true);
    await scoreEdit(all, body(), 'c');
    expect(all.alert).toHaveBeenCalledWith(expect.stringContaining('80 % du plafond mensuel de 50 $'));
  });
});
