import { describe, expect, it, vi } from 'vitest';
import { DEADLINE_MS, MIN_ATTEMPT_MS, ProviderError, type Completion, type ModelClient, type ModelRequest } from './anthropic';
import { RECHECK_MS, withFallbackKey } from './fallback';

const request: ModelRequest = { instructions: 'i', catalog: 'c', tools: [], turn: 't' };
const done = (name: string): Completion => ({ calls: [{ name, input: {} }], usage: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1 } });
const outOfCredits = () => new ProviderError('HTTP 400', 'req_1', true);

/** Un client qui rend, dans l'ordre, ce qu'on lui donne ; il garde les demandes reçues. */
function client(...results: (Completion | ProviderError)[]) {
  const received: ModelRequest[] = [];
  const model: ModelClient = {
    complete: async (sent) => {
      received.push(sent);
      const next = results[received.length - 1]!;
      if (next instanceof ProviderError) throw next;
      return next;
    },
  };
  return { model, received };
}

function setup(primary: ReturnType<typeof client>, secondary: ReturnType<typeof client>) {
  let now = 0;
  const onSwitch = vi.fn<() => void>();
  const model = withFallbackKey(primary.model, secondary.model, { clock: () => now, onSwitch });
  return { model, onSwitch, advance: (ms: number) => (now += ms) };
}

describe('withFallbackKey', () => {
  it('la clé principale répond : la clé de secours ne sert pas', async () => {
    const primary = client(done('a'));
    const secondary = client();
    const { model, onSwitch } = setup(primary, secondary);
    expect(await model.complete(request)).toEqual(done('a'));
    expect(secondary.received).toHaveLength(0);
    expect(onSwitch).not.toHaveBeenCalled();
  });

  it('crédits épuisés : la même demande repart sur la clé de secours, avec le temps qui reste, et l’équipe est prévenue une fois', async () => {
    const primary = client(outOfCredits());
    const secondary = client(done('b'), done('c'));
    const { model, onSwitch, advance } = setup(primary, secondary);
    primary.model.complete = async (sent) => {
      advance(200);
      return client(outOfCredits()).model.complete(sent);
    };
    expect(await model.complete({ ...request, budgetMs: 10_000 })).toEqual(done('b'));
    expect(secondary.received[0]).toEqual({ ...request, budgetMs: 9_800 });
    expect(onSwitch).toHaveBeenCalledTimes(1);

    // Le tour suivant va droit à la clé de secours.
    expect(await model.complete(request)).toEqual(done('c'));
    expect(secondary.received[1]).toEqual(request);
    expect(onSwitch).toHaveBeenCalledTimes(1);
  });

  it('sans budget posé, le temps qui reste se compte sur DEADLINE_MS', async () => {
    const primary = client(outOfCredits());
    const secondary = client(done('b'));
    const { model } = setup(primary, secondary);
    await model.complete(request);
    expect(secondary.received[0]?.budgetMs).toBe(DEADLINE_MS);
  });

  it('une autre erreur du fournisseur ne bascule pas', async () => {
    const primary = client(new ProviderError('HTTP 529'));
    const secondary = client();
    const { model, onSwitch } = setup(primary, secondary);
    await expect(model.complete(request)).rejects.toMatchObject({ detail: 'HTTP 529' });
    expect(secondary.received).toHaveLength(0);
    expect(onSwitch).not.toHaveBeenCalled();
  });

  it('plus assez de temps pour un essai sur la clé de secours : l’erreur de la clé principale remonte', async () => {
    const primary = client(outOfCredits());
    const secondary = client(done('b'));
    const { model } = setup(primary, secondary);
    await expect(model.complete({ ...request, budgetMs: MIN_ATTEMPT_MS - 1 })).rejects.toMatchObject({ outOfCredits: true });
    expect(secondary.received).toHaveLength(0);
  });

  it('après RECHECK_MS, la clé principale est réessayée : ses crédits ont pu revenir', async () => {
    const primary = client(outOfCredits(), done('a'));
    const secondary = client(done('b'), done('c'));
    const { model, onSwitch, advance } = setup(primary, secondary);
    await model.complete(request);
    advance(RECHECK_MS - 1);
    expect(await model.complete(request)).toEqual(done('c'));
    advance(1);
    expect(await model.complete(request)).toEqual(done('a'));
    expect(primary.received).toHaveLength(2);
    expect(onSwitch).toHaveBeenCalledTimes(1);
  });

  it('les deux clés à court : l’erreur de la clé de secours remonte', async () => {
    const primary = client(outOfCredits());
    const secondary = client(new ProviderError('HTTP 400', 'req_2', true));
    const { model } = setup(primary, secondary);
    await expect(model.complete(request)).rejects.toMatchObject({ requestId: 'req_2', outOfCredits: true });
  });
});
