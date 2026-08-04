import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SnapshotClient, SNAPSHOT_TIMEOUT_MS } from './snapshot.client';

// Sauvegarde/restauration des variables d'env consommées par le client, même
// convention que src/redis-microservice.spec.ts — jamais de valeur en dur
// dans le code du test, le secret est une chaîne de test locale sans lien
// avec un secret réel.
const ENV_KEYS = ['SAILS_INTERNAL_URL', 'INTERNAL_SNAPSHOT_SECRET'] as const;
const previousEnv: Record<(typeof ENV_KEYS)[number], string | undefined> = {
  SAILS_INTERNAL_URL: undefined,
  INTERNAL_SNAPSHOT_SECRET: undefined,
};

beforeEach(() => {
  for (const key of ENV_KEYS) previousEnv[key] = process.env[key];
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('SnapshotClient', () => {
  it('retourne un snapshot vide si Sails est injoignable', async () => {
    const client = new SnapshotClient();
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('ECONNREFUSED'));

    expect(await client.fetch('u1')).toEqual({ conversions: [] });
  });

  // Round 1 du fix : encodeURIComponent lève une URIError sur une surrogate
  // UTF-16 esseulée (`encodeURIComponent('\uD800')` throw « URI malformed »,
  // vérifié par le relecteur). La construction de l'URL doit rester DANS le
  // try (voir commentaire au site d'appel) — si elle en sortait, cette
  // promesse rejetterait au lieu de se résoudre en snapshot vide, brisant le
  // contrat « ne rejette jamais » que la tâche 8 fusionne dans un `merge`
  // RxJS (une source qui erre y termine le flux entier). `fetch` n'est même
  // pas censé être appelé : l'échec survient avant, à la construction de
  // l'URL.
  it("résout en snapshot vide sans jamais rejeter si le userId contient une surrogate UTF-16 esseulée", async () => {
    const client = new SnapshotClient();
    const spy = vi.spyOn(globalThis, 'fetch');

    await expect(client.fetch('\uD800')).resolves.toEqual({ conversions: [] });
    expect(spy).not.toHaveBeenCalled();
  });

  it('transmet le secret interne', async () => {
    process.env.INTERNAL_SNAPSHOT_SECRET = 'test-secret';
    const client = new SnapshotClient();
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ conversions: [] }), { status: 200 }),
    );

    await client.fetch('u1');

    expect(spy.mock.calls[0]?.[1]).toMatchObject({
      headers: { 'x-internal-secret': 'test-secret' },
    });
  });

  // Contrainte de la brief T7 : ce header est ce qui distingue le trafic
  // interne (limiteur IP neutralisé côté hub/api) du trafic nginx. L'ajouter
  // ferait tomber toute reconnexion de masse dans un seau de rate-limit
  // partagé (120 req/min/IP), au lieu du seau dédié 20 req/min/userId.
  it("n'envoie jamais x-forwarded-for", async () => {
    const client = new SnapshotClient();
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ conversions: [] }), { status: 200 }),
    );

    await client.fetch('u1');

    const init = spy.mock.calls[0]?.[1] as RequestInit;
    const headers = init.headers as Record<string, string>;
    expect(Object.keys(headers).map((h) => h.toLowerCase())).not.toContain('x-forwarded-for');
  });

  it('construit l\'URL depuis SAILS_INTERNAL_URL avec le userId encodé', async () => {
    process.env.SAILS_INTERNAL_URL = 'http://api-test:1338';
    const client = new SnapshotClient();
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ conversions: [] }), { status: 200 }),
    );

    await client.fetch('user with space');

    expect(spy.mock.calls[0]?.[0]).toBe(
      'http://api-test:1338/api/internal/events-snapshot?userId=user%20with%20space',
    );
  });

  it('retombe sur http://api:1338 si SAILS_INTERNAL_URL est absent', async () => {
    delete process.env.SAILS_INTERNAL_URL;
    const client = new SnapshotClient();
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ conversions: [] }), { status: 200 }),
    );

    await client.fetch('u1');

    expect(spy.mock.calls[0]?.[0]).toBe('http://api:1338/api/internal/events-snapshot?userId=u1');
  });

  it('retourne le snapshot reçu quand la réponse est 200 avec un corps valide', async () => {
    const client = new SnapshotClient();
    const conversions = [{ idConversion: 'c1', step: 2, appName: 'pianoconvert' }];
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ conversions }), { status: 200 }),
    );

    expect(await client.fetch('u1')).toEqual({ conversions });
  });

  // Statuts couverts par l'endpoint T4 : 401 (secret absent/faux, fail-closed)
  // et 429 (rate-limit 120/min/IP ou 20/min/userId), 500 pour la classe
  // générale HTTP non-2xx. Le corps est un JSON VALIDE et NON VIDE
  // (conversions non vide) — un corps vide léverait une SyntaxError au
  // parsing, absorbée par le `catch` générique, ce qui ferait passer ce test
  // même sans la garde `!res.ok` qu'il est censé protéger (retour au round 1
  // du fix, corrigé par le relecteur). Avec un corps valide, si la garde
  // disparaissait, `client.fetch()` retournerait les conversions du corps —
  // pas `{conversions: []}` — et ce test deviendrait rouge. Vérifié
  // manuellement en retirant temporairement le bloc `if (!res.ok)` : les 3
  // cas échouent alors avec la conversion factice au lieu du tableau vide.
  it.each([401, 429, 500])('retourne un snapshot vide sur une réponse HTTP %i', async (status) => {
    const client = new SnapshotClient();
    const body = JSON.stringify({ conversions: [{ idConversion: 'x', step: 1, appName: 'a' }] });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(body, { status }));

    expect(await client.fetch('u1')).toEqual({ conversions: [] });
  });

  it('retourne un snapshot vide si le corps 200 est un JSON illisible', async () => {
    const client = new SnapshotClient();
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('not json', { status: 200 }));

    expect(await client.fetch('u1')).toEqual({ conversions: [] });
  });

  // Le corps vient du réseau, même principe de défiance que
  // RedisListenerController.assertValidPayload (src/events/redis-listener.controller.ts) :
  // un contrat d'endpoint qui dérive un jour ne doit pas faire planter le
  // consommateur aval (T8), il doit dégrader comme n'importe quelle autre panne.
  it('retourne un snapshot vide si le corps 200 ne porte pas conversions[]', async () => {
    const client = new SnapshotClient();
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ oops: true }), { status: 200 }),
    );

    expect(await client.fetch('u1')).toEqual({ conversions: [] });
  });

  it('abandonne au-delà du délai imparti et retourne un snapshot vide', async () => {
    vi.useFakeTimers();
    const client = new SnapshotClient();

    vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      return new Promise((_resolve, reject) => {
        const signal = (init as RequestInit | undefined)?.signal;
        signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        });
      });
    });

    const pending = client.fetch('u1');
    await vi.advanceTimersByTimeAsync(SNAPSHOT_TIMEOUT_MS + 10);

    expect(await pending).toEqual({ conversions: [] });
  });
});
