import { describe, expect, it, vi } from 'vitest';
import { DEADLINE_MS, MIN_ATTEMPT_MS, ProviderError, type Completion, type ModelClient, type ModelRequest } from './anthropic';
import { RECHECK_MS, withFallbackKey } from './fallback';

const request: ModelRequest = { instructions: 'i', catalog: 'c', tools: [], turn: 't' };
const done = (name: string): Completion => ({ calls: [{ name, input: {} }], usage: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1 } });
const outOfCredits = () => new ProviderError('HTTP 400', 'req_1', true);
/** Ce que rend la clé de secours : la réponse, marquée pour le journal. */
const viaFallback = (name: string): Completion => ({ ...done(name), fallbackKey: true });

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
  const onExhausted = vi.fn<() => void>();
  const model = withFallbackKey(primary.model, secondary.model, { clock: () => now, onSwitch, onExhausted });
  return { model, onSwitch, onExhausted, advance: (ms: number) => (now += ms) };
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
    expect(await model.complete({ ...request, budgetMs: 10_000 })).toEqual(viaFallback('b'));
    expect(secondary.received[0]).toEqual({ ...request, budgetMs: 9_800 });
    expect(onSwitch).toHaveBeenCalledTimes(1);

    // Le tour suivant va droit à la clé de secours.
    expect(await model.complete(request)).toEqual(viaFallback('c'));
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
    expect(await model.complete(request)).toEqual(viaFallback('c'));
    advance(1);
    expect(await model.complete(request)).toEqual(done('a'));
    expect(primary.received).toHaveLength(2);
    expect(onSwitch).toHaveBeenCalledTimes(1);
  });

  it('les deux clés à court : l’erreur de la clé de secours remonte, et l’équipe est prévenue une fois', async () => {
    const secondaryOut = () => new ProviderError('HTTP 400', 'req_2', true);
    const primary = client(outOfCredits(), outOfCredits(), outOfCredits());
    const secondary = client(secondaryOut(), secondaryOut(), done('c'), secondaryOut());
    const { model, onExhausted } = setup(primary, secondary);
    await expect(model.complete(request)).rejects.toMatchObject({ requestId: 'req_2', outOfCredits: true });
    await expect(model.complete(request)).rejects.toMatchObject({ outOfCredits: true });
    expect(onExhausted).toHaveBeenCalledTimes(1);

    // La clé de secours rechargée répond : un nouvel épuisement prévient de nouveau.
    expect(await model.complete(request)).toEqual(viaFallback('c'));
    await expect(model.complete(request)).rejects.toMatchObject({ outOfCredits: true });
    expect(onExhausted).toHaveBeenCalledTimes(2);
  });

  it('les deux clés à court : chaque demande retente d’abord la clé principale, qui répond dès qu’elle est rechargée', async () => {
    const primary = client(outOfCredits(), outOfCredits(), done('a'));
    const secondary = client(outOfCredits(), outOfCredits());
    const { model, onSwitch, onExhausted } = setup(primary, secondary);
    await expect(model.complete(request)).rejects.toMatchObject({ outOfCredits: true });
    await expect(model.complete(request)).rejects.toMatchObject({ outOfCredits: true });
    expect(await model.complete(request)).toEqual(done('a'));
    expect(primary.received).toHaveLength(3);
    // Une seule alerte de chaque sorte pour ce double épuisement.
    expect([onSwitch.mock.calls.length, onExhausted.mock.calls.length]).toEqual([1, 1]);
  });

  it('la clé principale revenue après un double épuisement : son épuisement suivant prévient de nouveau', async () => {
    const primary = client(outOfCredits(), done('a'), outOfCredits());
    const secondary = client(outOfCredits(), outOfCredits());
    const { model, onSwitch, onExhausted, advance } = setup(primary, secondary);
    await expect(model.complete(request)).rejects.toMatchObject({ outOfCredits: true });
    advance(RECHECK_MS);
    expect(await model.complete(request)).toEqual(done('a'));
    await expect(model.complete(request)).rejects.toMatchObject({ outOfCredits: true });
    expect([onSwitch.mock.calls.length, onExhausted.mock.calls.length]).toEqual([2, 2]);
  });

  it('la clé principale revenue pendant qu’une demande attend la clé de secours : l’échec de celle-ci ne prévient pas d’un double épuisement', async () => {
    const primary = client(outOfCredits(), done('a'), outOfCredits());
    let refuse: (error: ProviderError) => void = () => undefined;
    const pending = new Promise<Completion>((_, reject) => (refuse = reject));
    const later = client(done('c'));
    let calls = 0;
    const secondary = { received: later.received, model: { complete: (sent: ModelRequest) => (calls++ === 0 ? pending : later.model.complete(sent)) } };
    const { model, onSwitch, onExhausted, advance } = setup(primary, secondary);
    const waiting = model.complete(request).catch((error: unknown) => error);
    // La demande attend la clé de secours avant que le temps ne passe.
    await vi.waitFor(() => expect(calls).toBe(1));
    advance(RECHECK_MS);
    expect(await model.complete(request)).toEqual(done('a'));
    refuse(outOfCredits());
    expect(await waiting).toMatchObject({ outOfCredits: true });
    expect(onExhausted).not.toHaveBeenCalled();
    // La clé principale de nouveau à court : nouvelle bascule, nouvelle alerte.
    expect(await model.complete(request)).toEqual(viaFallback('c'));
    expect(onSwitch).toHaveBeenCalledTimes(2);
  });

  it('les deux clés à court, une demande sans le temps d’essayer la clé de secours : la suivante retente la clé principale', async () => {
    const primary = client(outOfCredits(), outOfCredits(), done('a'));
    const secondary = client(outOfCredits());
    const { model } = setup(primary, secondary);
    await expect(model.complete(request)).rejects.toMatchObject({ outOfCredits: true });
    await expect(model.complete({ ...request, budgetMs: MIN_ATTEMPT_MS - 1 })).rejects.toMatchObject({ outOfCredits: true });
    expect(await model.complete(request)).toEqual(done('a'));
    expect(secondary.received).toHaveLength(1);
  });

  it('une autre erreur de la clé de secours ne passe pas pour un épuisement', async () => {
    const primary = client(outOfCredits());
    const secondary = client(new ProviderError('HTTP 529'));
    const { model, onExhausted } = setup(primary, secondary);
    await expect(model.complete(request)).rejects.toMatchObject({ detail: 'HTTP 529' });
    expect(onExhausted).not.toHaveBeenCalled();
  });

  it('la réponse de la clé principale n’est pas marquée', async () => {
    const { model } = setup(client(done('a')), client());
    expect((await model.complete(request)).fallbackKey).toBeUndefined();
  });

  it('sans horloge donnée, le temps se compte sur l’horloge monotone : un saut de l’heure système ne rouvre pas la clé principale', async () => {
    const primary = client(outOfCredits(), done('a'));
    const secondary = client(done('b'), done('c'));
    vi.spyOn(performance, 'now').mockReturnValue(1_000);
    const wall = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const model = withFallbackKey(primary.model, secondary.model);
      await model.complete(request);
      wall.mockReturnValue(1_000 + RECHECK_MS);
      expect(await model.complete(request)).toEqual(viaFallback('c'));
      expect(primary.received).toHaveLength(1);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
