import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SnapshotClient, SNAPSHOT_TIMEOUT_MS } from './snapshot.client';
import { SnapshotStats } from './snapshot-stats.service';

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
    const client = new SnapshotClient(new SnapshotStats());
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
    const client = new SnapshotClient(new SnapshotStats());
    const spy = vi.spyOn(globalThis, 'fetch');

    await expect(client.fetch('\uD800')).resolves.toEqual({ conversions: [] });
    expect(spy).not.toHaveBeenCalled();
  });

  it('transmet le secret interne', async () => {
    process.env.INTERNAL_SNAPSHOT_SECRET = 'test-secret';
    const client = new SnapshotClient(new SnapshotStats());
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
    const client = new SnapshotClient(new SnapshotStats());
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
    const client = new SnapshotClient(new SnapshotStats());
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
    const client = new SnapshotClient(new SnapshotStats());
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ conversions: [] }), { status: 200 }),
    );

    await client.fetch('u1');

    expect(spy.mock.calls[0]?.[0]).toBe('http://api:1338/api/internal/events-snapshot?userId=u1');
  });

  it('retourne le snapshot reçu quand la réponse est 200 avec un corps valide', async () => {
    const client = new SnapshotClient(new SnapshotStats());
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
    const client = new SnapshotClient(new SnapshotStats());
    const body = JSON.stringify({ conversions: [{ idConversion: 'x', step: 1, appName: 'a' }] });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(body, { status }));

    expect(await client.fetch('u1')).toEqual({ conversions: [] });
  });

  it('retourne un snapshot vide si le corps 200 est un JSON illisible', async () => {
    const client = new SnapshotClient(new SnapshotStats());
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('not json', { status: 200 }));

    expect(await client.fetch('u1')).toEqual({ conversions: [] });
  });

  // Le corps vient du réseau, même principe de défiance que
  // RedisListenerController.assertValidPayload (src/events/redis-listener.controller.ts) :
  // un contrat d'endpoint qui dérive un jour ne doit pas faire planter le
  // consommateur aval (T8), il doit dégrader comme n'importe quelle autre panne.
  it('retourne un snapshot vide si le corps 200 ne porte pas conversions[]', async () => {
    const client = new SnapshotClient(new SnapshotStats());
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ oops: true }), { status: 200 }),
    );

    expect(await client.fetch('u1')).toEqual({ conversions: [] });
  });

  it('abandonne au-delà du délai imparti et retourne un snapshot vide', async () => {
    vi.useFakeTimers();
    const client = new SnapshotClient(new SnapshotStats());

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

// Le mode dégradé du snapshot était SILENCIEUX pour l'exploitant : chaque
// échec produit bien un `warn`, mais sans dénominateur « 10 échecs sur 24 h »
// ne se distingue pas d'une panne franche. Mesuré en production le
// 2026-08-06 : 10 échecs pour 759 ouvertures, soit 1,3 %.
//
// Les causes sont comptées SÉPARÉMENT parce qu'elles appellent trois runbooks
// incompatibles : http_401 = secrets divergents entre conteneurs, http_429 =
// un utilisateur qui reconnecte trop vite, timeout/network = hub/api qui
// décroche.
// Le contrat de sortie du client, et non plus le corps de hub/api relayé
// verbatim. `credits` et `creditsAt` sont SOLIDAIRES : le consommateur front
// s'en sert pour départager snapshot et live par comparaison d'horodatages, et
// un solde sans date valide désactiverait silencieusement, définitivement, la
// resynchronisation pour cet onglet.
describe('SnapshotClient — normalisation du contrat', () => {
  it('relaie les pots offert et acheté du snapshot', async () => {
    // Sans eux, la moitié du correctif SSE était inerte : un débit sur le pot
    // ACHETÉ restait invisible à chaque reconnexion — le cas d'un client qui
    // vient justement de payer.
    const client = new SnapshotClient(new SnapshotStats());
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          conversions: [],
          credits: 2,
          offerCredits: 1,
          purchasedCredits: 3,
          creditsAt: 1700,
        }),
        { status: 200 },
      ),
    );
    expect(await client.fetch('u1')).toEqual({
      conversions: [],
      credits: 2,
      offerCredits: 1,
      purchasedCredits: 3,
      creditsAt: 1700,
    });
  });

  it('omet un pot non numérique sans perdre le reste du snapshot', async () => {
    // Côté front la valeur alimente une SOMME : la relayer non numérique la
    // ferait basculer en NaN, donc un badge vide. Les deux pots additionnels
    // sont validés chacun pour soi — leur absence n'empêche pas d'ordonner le
    // solde d'abonnement, contrairement à `creditsAt`.
    const client = new SnapshotClient(new SnapshotStats());
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          conversions: [],
          credits: 2,
          offerCredits: 'beaucoup',
          purchasedCredits: 3,
          creditsAt: 1700,
        }),
        { status: 200 },
      ),
    );
    expect(await client.fetch('u1')).toEqual({
      conversions: [],
      credits: 2,
      purchasedCredits: 3,
      creditsAt: 1700,
    });
  });

  it('relaie spendableByApp avec le solde', async () => {
    const client = new SnapshotClient(new SnapshotStats());
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({ conversions: [], credits: 2, creditsAt: 1700, spendableByApp: { bandconvert: 2, pianogo: 0 } }),
        { status: 200 },
      ),
    );
    expect(await client.fetch('u1')).toEqual({
      conversions: [],
      credits: 2,
      creditsAt: 1700,
      spendableByApp: { bandconvert: 2, pianogo: 0 },
    });
  });

  it('omet spendableByApp entier si une valeur est non numérique', async () => {
    // Relayé à moitié, une app manquante se lirait « 0 crédit » côté front.
    const client = new SnapshotClient(new SnapshotStats());
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({ conversions: [], credits: 2, creditsAt: 1700, spendableByApp: { bandconvert: 2, pianogo: 'x' } }),
        { status: 200 },
      ),
    );
    expect(await client.fetch('u1')).toEqual({ conversions: [], credits: 2, creditsAt: 1700 });
  });

  it('omet spendableByApp hors objet', async () => {
    const client = new SnapshotClient(new SnapshotStats());
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ conversions: [], credits: 2, creditsAt: 1700, spendableByApp: [2] }), { status: 200 }),
    );
    expect(await client.fetch('u1')).toEqual({ conversions: [], credits: 2, creditsAt: 1700 });
  });

  const DECISIONS = {
    creditsByApp: { pianoconvert: 0, all: 2 },
    pianogoCredits: { balance: 4, nextGrantAt: null },
    refusalByApp: { pianoconvert: 'SUBSCRIPTION_PAUSED', bandconvert: null },
    walletCredits: 0,
    plans: [{ plan: 'solo', app: 'pianoconvert', status: 'paused' }],
    upgradeOffered: false,
    resumeOffered: true,
    purchaseDecisions: {
      universe: {
        month: { allowed: true, billedElsewhere: [{ provider: 'google', manageUrl: 'https://play.google.com/store/account/subscriptions' }] },
        year: { allowed: true },
      },
      pianogo: { half_year: { allowed: false, code: 'plan_covered' } },
      solo: { pianoconvert: { month: { allowed: false, code: 'pianogo_already_billed_by_store', provider: 'apple', manageUrl: null } } },
    },
  };

  it('relaie ventilation, pot PianoGo et décisions avec le solde', async () => {
    const client = new SnapshotClient(new SnapshotStats());
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ conversions: [], credits: 2, creditsAt: 1700, ...DECISIONS }), { status: 200 }),
    );
    expect(await client.fetch('u1')).toEqual({ conversions: [], credits: 2, creditsAt: 1700, ...DECISIONS });
  });

  it('pas de décisions sans solde daté', async () => {
    const client = new SnapshotClient(new SnapshotStats());
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ conversions: [], ...DECISIONS }), { status: 200 }),
    );
    expect(await client.fetch('u1')).toEqual({ conversions: [] });
  });

  it.each([
    ['creditsByApp', { pianoconvert: '2' }],
    ['pianogoCredits', { balance: '4', nextGrantAt: null }],
    ['pianogoCredits', { balance: 4 }],
    ['refusalByApp', { pianoconvert: 402 }],
    ['refusalByApp', ['SUBSCRIPTION_PAUSED']],
    ['walletCredits', '3'],
    ['plans', [{ plan: 'solo', app: 3, status: 'paused' }]],
    ['plans', { plan: 'solo' }],
    ['upgradeOffered', 'false'],
    ['resumeOffered', 1],
    // Chaque cas n'a qu'un défaut : `solo` présent partout sauf dans le premier.
    ['purchaseDecisions', { universe: { month: { allowed: true } } }],
    ['purchaseDecisions', [{ solo: {} }]],
    ['purchaseDecisions', { solo: [] }],
    ['purchaseDecisions', { solo: {}, universe: [{ allowed: true }] }],
    ['purchaseDecisions', { solo: {}, pianogo: { month: { allowed: false, code: 'pianogo_already_billed_by_store', provider: 1 } } }],
    ['purchaseDecisions', { solo: {}, pianogo: { month: { allowed: false, code: 'plan_covered', manageUrl: 2 } } }],
    ['purchaseDecisions', { solo: {}, universe: { year: { allowed: true, billedElsewhere: { provider: 'apple' } } } }],
    ['purchaseDecisions', { solo: {}, universe: { year: { allowed: true, billedElsewhere: [{ provider: 'apple', manageUrl: 3 }] } } }],
    ['purchaseDecisions', { solo: {}, universe: { month: { allowed: 'true' } } }],
    ['purchaseDecisions', { solo: {}, universe: { month: { allowed: false } } }],
    ['purchaseDecisions', { solo: { pianoconvert: { month: { allowed: true, billedElsewhere: [{ manageUrl: null }] } } } }],
    ['purchaseDecisions', { solo: { pianoconvert: { allowed: true } } }],
  ])('omet %s de forme inattendue, garde les autres', async (key, value) => {
    const client = new SnapshotClient(new SnapshotStats());
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ conversions: [], credits: 2, creditsAt: 1700, ...DECISIONS, [key]: value }), {
        status: 200,
      }),
    );
    const snapshot = await client.fetch('u1');
    expect(snapshot).not.toHaveProperty(key);
    const others = Object.keys(DECISIONS).filter((name) => name !== key);
    for (const name of others) expect(snapshot).toHaveProperty(name);
  });

  it('laisse passer credits et creditsAt quand les deux sont des nombres', async () => {
    const client = new SnapshotClient(new SnapshotStats());
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ conversions: [], credits: 42, creditsAt: 1700 }), { status: 200 }),
    );

    // Contrefactuel vérifié : oublier de recopier `credits` dans
    // normalizeSnapshot → `expected undefined to be 42`.
    expect(await client.fetch('u1')).toEqual({ conversions: [], credits: 42, creditsAt: 1700 });
  });

  // Contrefactuel vérifié : rétablir `return body` → `credits` sort à "42"
  // (chaîne) et la comparaison de fraîcheur côté front devient toujours fausse.
  it('écarte un solde non numérique plutôt que de le relayer', async () => {
    const client = new SnapshotClient(new SnapshotStats());
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ conversions: [], credits: '42', creditsAt: 1700 }), { status: 200 }),
    );

    expect(await client.fetch('u1')).toEqual({ conversions: [] });
  });

  // Contrefactuel vérifié : valider `credits` indépendamment de `creditsAt` →
  // un solde non ordonnable sort et peut écraser une valeur plus fraîche.
  it('écarte un solde sans horodatage : il ne pourrait pas être ordonné', async () => {
    const client = new SnapshotClient(new SnapshotStats());
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ conversions: [{ idConversion: 'c1', step: 1, appName: 'a' }], credits: 42 }), {
        status: 200,
      }),
    );

    expect(await client.fetch('u1')).toEqual({
      conversions: [{ idConversion: 'c1', step: 1, appName: 'a' }],
    });
  });

  it('ne relaie aucun champ hors contrat', async () => {
    const client = new SnapshotClient(new SnapshotStats());
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ conversions: [], champInattendu: 'x' }), { status: 200 }),
    );

    expect(await client.fetch('u1')).toEqual({ conversions: [] });
  });
});

describe('SnapshotStats — classification des échecs', () => {
  it('compte un succès', async () => {
    const stats = new SnapshotStats();
    const client = new SnapshotClient(stats);
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ conversions: [] }), { status: 200 }),
    );

    await client.fetch('u1');

    // Contrefactuel vérifié : retirer `this.stats.recordSuccess()` →
    // `expected { ok: 0, failed: {} } to deeply equal { ok: 1, failed: {} }`.
    expect(stats.snapshot()).toEqual({ ok: 1, failed: {} });
  });

  // Contrefactuel vérifié : retirer `recordFailure(\`http_${res.status}\`)` →
  // `expected {} to deeply equal { http_429: 1 }`.
  it.each([401, 429, 500])('classe un statut HTTP %s sous sa propre clé', async (statusCode) => {
    const stats = new SnapshotStats();
    const client = new SnapshotClient(stats);
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('', { status: statusCode }));

    await client.fetch('u1');

    expect(stats.snapshot()).toEqual({ ok: 0, failed: { [`http_${statusCode}`]: 1 } });
  });

  // Contrefactuel vérifié : retirer la branche `err instanceof SyntaxError` de
  // classifyFailure → l'échec est compté en `network`, ce qui enverrait
  // l'exploitant chercher une panne réseau pour un contrat d'API cassé.
  it("distingue un corps illisible d'une panne réseau", async () => {
    const stats = new SnapshotStats();
    const client = new SnapshotClient(stats);
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('pas du json', { status: 200 }));

    await client.fetch('u1');

    expect(stats.snapshot()).toEqual({ ok: 0, failed: { invalid_json: 1 } });
  });

  it('compte une forme de corps inattendue à part', async () => {
    const stats = new SnapshotStats();
    const client = new SnapshotClient(stats);
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ oops: true }), { status: 200 }),
    );

    await client.fetch('u1');

    expect(stats.snapshot()).toEqual({ ok: 0, failed: { malformed: 1 } });
  });

  it('compte un userId malformé à part', async () => {
    const stats = new SnapshotStats();
    const client = new SnapshotClient(stats);

    await client.fetch('\uD800');

    expect(stats.snapshot()).toEqual({ ok: 0, failed: { invalid_user_id: 1 } });
  });

  it('compte une panne réseau sous network', async () => {
    const stats = new SnapshotStats();
    const client = new SnapshotClient(stats);
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('ECONNREFUSED'));

    await client.fetch('u1');

    expect(stats.snapshot()).toEqual({ ok: 0, failed: { network: 1 } });
  });

  // LE test qui justifie `signal.aborted` plutôt que `err.name`. Vérifié par
  // exécution sur Node v24.15.0 : un fetch vers un port fermé rejette avec un
  // `TypeError` alors que `signal.aborted` vaut false — se fier au nom
  // d'erreur sur-déclarerait des timeouts et ferait chercher une lenteur de
  // hub/api là où il y a une panne de connexion.
  //
  // Contrefactuel vérifié : remplacer `signal.aborted` par
  // `(err as Error)?.name === 'AbortError'` → ce test passe encore, mais le
  // test `network` ci-dessus tombe si le rejet porte ce nom. L'ordre compte
  // aussi : `aborted` testé en premier attrape un délai dépassé pendant
  // `res.json()`.
  it('compte un dépassement de délai sous timeout, pas sous network', async () => {
    vi.useFakeTimers();
    const stats = new SnapshotStats();
    const client = new SnapshotClient(stats);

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
    await pending;

    expect(stats.snapshot()).toEqual({ ok: 0, failed: { timeout: 1 } });
  });
});
