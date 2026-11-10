import { describe, expect, it, vi } from 'vitest';
import { NOW, REQUEST_ID, USER } from '../test/service-deps';
import { feedback, type FeedbackDeps } from './feedback';
import type { IdentityResult } from './identity';

function deps(who: IdentityResult = USER, vote: FeedbackDeps['journal']['vote'] = async () => true) {
  const all = {
    identify: vi.fn<FeedbackDeps['identify']>(async () => who),
    journal: { vote: vi.fn<FeedbackDeps['journal']['vote']>(vote) },
    logFailure: vi.fn<FeedbackDeps['logFailure']>(),
    now: () => NOW,
  };
  return all;
}

describe('POST /api/assistant/feedback', () => {
  it('pose, change et retire l’avis de l’utilisateur sur sa demande, à l’heure du service', async () => {
    const all = deps();
    expect(await feedback(all, { requestId: REQUEST_ID, vote: 'up' }, 'c')).toEqual({ status: 200, body: { recorded: true } });
    expect(await feedback(all, { requestId: REQUEST_ID, vote: 'down' }, 'c')).toEqual({ status: 200, body: { recorded: true } });
    expect(await feedback(all, { requestId: REQUEST_ID, vote: null }, 'c')).toEqual({ status: 200, body: { recorded: true } });
    expect(all.journal.vote.mock.calls).toEqual([
      ['u1', REQUEST_ID, 'up', NOW],
      ['u1', REQUEST_ID, 'down', NOW],
      ['u1', REQUEST_ID, null, NOW],
    ]);
    expect(all.identify).toHaveBeenCalledWith('c');
  });

  it('aucun tour au journal pour cette demande : rien n’est noté, le front n’a pas d’erreur à montrer', async () => {
    expect(await feedback(deps(USER, async () => false), { requestId: REQUEST_ID, vote: 'up' }, 'c')).toEqual({ status: 200, body: { recorded: false } });
  });

  it('corps invalide, sans demander l’identité : vote inconnu, absent, identifiant qui n’est pas un UUID', async () => {
    const all = deps();
    for (const raw of [{ requestId: REQUEST_ID, vote: 'meh' }, { requestId: REQUEST_ID }, { requestId: 'r1', vote: 'up' }, null]) {
      expect(await feedback(all, raw, 'c')).toEqual({ status: 400, body: { error: 'invalid_body' } });
    }
    expect(all.identify).not.toHaveBeenCalled();
    expect(all.journal.vote).not.toHaveBeenCalled();
  });

  it('anonyme, HUB indisponible, session de support : refusés, rien n’est noté', async () => {
    const support: IdentityResult = { kind: 'user', identity: { ...(USER as Extract<IdentityResult, { kind: 'user' }>).identity, support: true } };
    const cases: [IdentityResult, number, string][] = [
      [{ kind: 'anonymous' }, 401, 'unauthenticated'],
      [{ kind: 'unavailable', detail: 'HTTP 502' }, 503, 'assistant_unavailable'],
      [support, 403, 'support_session'],
    ];
    for (const [who, status, error] of cases) {
      const all = deps(who);
      expect(await feedback(all, { requestId: REQUEST_ID, vote: 'up' }, 'c')).toEqual({ status, body: { error } });
      expect(all.journal.vote).not.toHaveBeenCalled();
    }
  });

  it('journal en panne : la panne se trace, la réponse part quand même', async () => {
    const all = deps(USER, async () => {
      throw new Error('mongo down');
    });
    expect(await feedback(all, { requestId: REQUEST_ID, vote: 'down' }, 'c')).toEqual({ status: 200, body: { recorded: false } });
    expect(all.logFailure).toHaveBeenCalledWith('avis non noté, utilisateur u1', expect.any(Error));
  });
});
