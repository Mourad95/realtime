import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { sign as signJwt } from 'jsonwebtoken';
import { buildApp, REDIS_RETRY_ATTEMPTS, REDIS_RETRY_DELAY_MS } from './main';

// Même double ioredis que redis-microservice.spec.ts / redis-payload-shape.spec.ts
// (voir ces fichiers pour l'explication complète du require() patché au
// niveau Module._load). FakeIoRedis étend EventEmitter : émettre
// 'reconnecting'/'error'/'end' directement dessus reproduit fidèlement les
// écouteurs posés par ServerRedis (registerReconnectListener,
// registerErrorListener, registerEndListener — server-redis.js).
const require = createRequire(import.meta.url);
type FakeClient = {
  // `options` est ce que ServerRedis a réellement passé au constructeur
  // ioredis (getClientOptions, server-redis.js) — capturé par le double dans
  // son constructeur. C'est la seule surface qui permette de vérifier qu'un
  // réglage déclaré dans main.ts atteint bien le client.
  options: Record<string, unknown>;
  emit: (event: string, ...args: unknown[]) => boolean;
};
const FakeIoRedis: { instances: FakeClient[] } = require('../test/fixtures/fake-ioredis.cjs');

/**
 * C2 (revue finale de branche) : « Redis injoignable » était le mode de
 * panne le plus important de la spec (§5) et rien ne l'implémentait —
 * /health répondait 200 inconditionnellement, aucun flux SSE actif ne se
 * fermait. Ces tests simulent la perte de connexion Redis APRÈS un
 * démarrage réussi (pas au démarrage — REDIS_HOST manquant est déjà
 * couvert par main.spec.ts), le scénario que la spec désigne comme le plus
 * critique : le pipeline restant muet 73,7s en moyenne entre deux
 * événements, une fenêtre de coupure contient typiquement l'unique
 * `finalStep` d'une conversion.
 */
describe('C2 — Redis injoignable après un démarrage réussi', () => {
  const previousRedisHost = process.env.REDIS_HOST;
  const previousRedisPort = process.env.REDIS_PORT;
  const previousJwtSecret = process.env.JWT_SECRET;
  const previousSailsUrl = process.env.SAILS_INTERNAL_URL;

  beforeEach(() => {
    FakeIoRedis.instances = [];
    process.env.REDIS_HOST = '127.0.0.1';
    process.env.REDIS_PORT = '6379';
    // 'test-secret' : chaîne locale de test, sans lien avec un secret réel
    // (même convention que le reste de la suite).
    process.env.JWT_SECRET = 'test-secret';
    // Rien n'écoute sur ce port : SnapshotClient échoue vite et dégrade sur
    // {conversions: []} — pas de hub/api réel requis pour ces tests.
    process.env.SAILS_INTERNAL_URL = 'http://127.0.0.1:1';
  });

  afterEach(() => {
    if (previousRedisHost === undefined) delete process.env.REDIS_HOST;
    else process.env.REDIS_HOST = previousRedisHost;

    if (previousRedisPort === undefined) delete process.env.REDIS_PORT;
    else process.env.REDIS_PORT = previousRedisPort;

    if (previousJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousJwtSecret;

    if (previousSailsUrl === undefined) delete process.env.SAILS_INTERNAL_URL;
    else process.env.SAILS_INTERNAL_URL = previousSailsUrl;
  });

  // Contrefactuel vérifié : en réintroduisant `return { status: 'ok',
  // rejectedEvents: ... }` inconditionnel dans HealthController (l'état
  // d'avant ce fix), ce test échoue avec :
  //   AssertionError: expected 200 to be 503 // Object.is equality
  // (rapporté en détail, avec la sortie brute, dans FINAL-fix-report.md).
  it("/health passe de 200/ok à 503/degraded quand le client Redis signale 'reconnecting' après un démarrage réussi", async () => {
    const app = await buildApp({ connectRedis: true });

    const before = await app.inject({ method: 'GET', url: '/health' });
    expect(before.statusCode).toBe(200);
    expect(before.json()).toMatchObject({ status: 'ok', redis: { status: 'connected', healthy: true } });

    // instances[0] = subClient (créé en premier par ServerRedis.listen(),
    // voir server-redis.js) : c'est sur lui que registerReconnectListener
    // est posé en premier, même chemin que redis-payload-shape.spec.ts.
    const subClient = FakeIoRedis.instances[0];
    expect(subClient).toBeDefined();
    subClient.emit('reconnecting', 1000);

    const after = await app.inject({ method: 'GET', url: '/health' });
    expect(after.statusCode).toBe(503);
    expect(after.json()).toMatchObject({ status: 'degraded', redis: { status: 'reconnecting', healthy: false } });

    await app.close();
  });

  // Vérifie la ligne que la spec §5 désigne comme « la plus importante » :
  // fermer les flux SSE actifs pour forcer une reconnexion (et donc un
  // resnapshot) au lieu de laisser un flux ouvert, muet, en apparence sain.
  //
  // Contrefactuel vérifié : en retirant `takeUntil(this.redisHealth.unavailable$)`
  // de EventsController.buildStream(), ce test échoue avec :
  //   AssertionError: expected false to be true
  // (`reader.read()` ne renvoie jamais `done: true` dans la fenêtre de 20
  // tentatives — le flux reste ouvert indéfiniment malgré la coupure Redis ;
  // détail complet et sortie brute dans FINAL-fix-report.md).
  it("ferme un flux SSE déjà ouvert quand Redis devient injoignable, au lieu de le laisser silencieux", async () => {
    const app = await buildApp({ connectRedis: true });
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address();
    const port = typeof address === 'object' && address ? address.port : address;

    const token = signJwt({ userId: 'u1' }, 'test-secret', { algorithm: 'HS256' });
    const res = await fetch(`http://127.0.0.1:${port}/api/events`, {
      headers: { cookie: `token=${token}` },
    });
    expect(res.status).toBe(200);

    const reader = res.body!.getReader();
    // Preuve que le flux est réellement établi (au moins un octet) avant de
    // simuler la coupure — pas juste un 200 vide.
    const first = await reader.read();
    expect(first.value).toBeDefined();

    const subClient = FakeIoRedis.instances[0];
    subClient.emit('reconnecting', 1000);

    let done = false;
    for (let attempt = 0; attempt < 20 && !done; attempt++) {
      // eslint-disable-next-line no-await-in-loop
      const chunk = await reader.read();
      done = chunk.done;
    }
    expect(done).toBe(true);

    await app.close();
  }, 10_000);

  // Le pendant manquant des deux tests ci-dessus. Ils prouvent que le service
  // DÉGRADE ; aucun ne prouvait qu'il se RÉTABLIT. Or tout le réglage
  // retryAttempts/retryDelay de main.ts n'existe que pour ça : sans lui,
  // ServerRedis abandonne dès la première coupure et un incident transitoire
  // devient permanent. La moitié la plus coûteuse de l'invariant n'était pas
  // verrouillée.
  //
  // Contrefactuel vérifié : remplacer `isHealthy()` (redis-health.service.ts)
  // par un verrou anti-flapping —
  //   private degraded = false;
  //   setStatus(s) { this.status = s; if (s !== 'connected') this.degraded = true; ... }
  //   isHealthy() { return !this.degraded; }
  // — fait échouer CE test seul, avec `expected 503 to be 200`. Tous les
  // autres tests de la suite restent verts, y compris celui juste au-dessus.
  // C'est aussi une mutation plausible ("éviter le flapping de /health"),
  // pas un homme de paille : `unavailable$` déduplique déjà en amont.
  it("/health revient à 200 quand Redis se rétablit ('reconnecting' puis 'ready')", async () => {
    const app = await buildApp({ connectRedis: true });

    const subClient = FakeIoRedis.instances[0];
    expect(subClient).toBeDefined();

    subClient.emit('reconnecting', 1000);
    const degraded = await app.inject({ method: 'GET', url: '/health' });
    expect(degraded.statusCode).toBe(503);

    // 'ready' est ce que ServerRedis écoute pour repasser à 'connected'
    // (registerReadyListener, server-redis.js) — c'est l'événement qu'ioredis
    // émet à la reconnexion réussie, pas 'connect'.
    subClient.emit('ready');

    const restored = await app.inject({ method: 'GET', url: '/health' });
    expect(restored.statusCode).toBe(200);
    expect(restored.json()).toMatchObject({ status: 'ok', redis: { status: 'connected', healthy: true } });

    await app.close();
  });

  // main.ts consacre quinze lignes de commentaire à expliquer que sans
  // `retryAttempts`, ServerRedis.createRetryStrategy() renvoie `undefined` —
  // ce qu'ioredis interprète comme « abandonner définitivement », pas
  // « retenter plus tard ». Rien ne le vérifiait. On n'assert pas la présence
  // des options mais le COMPORTEMENT de la stratégie que ioredis appellera.
  //
  // Contrefactuel vérifié : retirer `retryAttempts: REDIS_RETRY_ATTEMPTS` de
  // connectMicroservice() (main.ts) → createRetryStrategy prend sa branche
  // `if (!getOptionsProp(this.options, 'retryAttempts'))` (server-redis.js) et
  // retourne `undefined` dès la 1re tentative → `expected undefined to be 5000`.
  //
  // ⚠️ Limite assumée, écrite plutôt que masquée : retirer `retryDelay` NE
  // fait PAS échouer les trois assertions comportementales, parce que
  // `getOptionsProp(this.options, 'retryDelay', 5000)` retombe sur exactement
  // la même valeur par défaut. Seul le `toMatchObject` ci-dessous l'attrape,
  // et c'est une assertion de présence. L'alternative — changer
  // REDIS_RETRY_DELAY_MS pour une valeur ≠ 5000 afin de rendre le test
  // discriminant — reviendrait à modifier le comportement de production pour
  // arranger un test.
  it('transmet retryAttempts/retryDelay à ioredis, et la stratégie ne renonce pas à la première coupure', async () => {
    const app = await buildApp({ connectRedis: true });

    const { options } = FakeIoRedis.instances[0];
    expect(options).toMatchObject({
      retryAttempts: REDIS_RETRY_ATTEMPTS,
      retryDelay: REDIS_RETRY_DELAY_MS,
    });

    const retryStrategy = options.retryStrategy as (times: number) => number | undefined;
    expect(typeof retryStrategy).toBe('function');
    // 1re coupure : doit retenter, pas abandonner.
    expect(retryStrategy(1)).toBe(REDIS_RETRY_DELAY_MS);
    // Borne incluse.
    expect(retryStrategy(REDIS_RETRY_ATTEMPTS)).toBe(REDIS_RETRY_DELAY_MS);
    // Au-delà : abandon, et c'est voulu — voir le commentaire de main.ts sur
    // le choix d'une borne finie (état terminal distinguable).
    expect(retryStrategy(REDIS_RETRY_ATTEMPTS + 1)).toBeUndefined();

    await app.close();
  });

  // Le corollaire du test précédent : l'abandon (tentatives épuisées, ou
  // fermeture du client) DOIT rester détectable, sinon la borne finie choisie
  // dans main.ts n'achète rien. ioredis émet 'end' quand retryStrategy cesse
  // de renvoyer un nombre ; ServerRedis le traduit en 'disconnected'
  // (registerEndListener). Aucun test n'exerçait ce listener : le statut
  // 'disconnected' n'était couvert qu'au niveau unitaire du service de santé,
  // sans preuve que l'événement du vrai transport y aboutisse.
  //
  // Contrefactuel vérifié — et le premier essai a été REJETÉ, ce qui vaut
  // d'être écrit : réduire `isHealthy()` à `return this.status !==
  // 'reconnecting'` fait bien échouer ce test, mais fait AUSSI échouer
  // `redis-health.service.spec.ts > devient dégradé sur 'disconnected'`
  // (2 failed | 65 passed mesuré). Cette mutation était donc déjà attrapée :
  // elle ne prouve rien sur l'apport de ce test-ci.
  //
  // Le contrefactuel retenu cible ce que ce test est SEUL à couvrir, le
  // câblage transport → santé : filtrer le statut dans la souscription de
  // main.ts —
  //   microservice.status.subscribe((s) => { if (s !== 'disconnected') redisHealth.setStatus(...) })
  // — laisse toute la suite verte et ne casse que ce test, avec
  // `expected 200 to be 503` (1 failed | 66 passed mesuré). C'est la preuve
  // recherchée : l'événement 'end' du VRAI transport aboutit bien à /health,
  // ce qu'aucun test unitaire du service de santé ne peut établir.
  //
  // ⚠️ Asserter AVANT app.close() : close() pose `isManuallyClosed = true`
  // puis quit(), et le double émet 'end' — un arrêt propre ne doit pas être
  // confondu avec une panne, c'est précisément ce que garde ServerRedis.
  it("expose 'disconnected' sur /health quand le client Redis abandonne (événement 'end')", async () => {
    const app = await buildApp({ connectRedis: true });

    FakeIoRedis.instances[0].emit('end');

    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({
      status: 'degraded',
      redis: { status: 'disconnected', healthy: false },
    });

    await app.close();
  });
});

// Un compteur de flux actifs qui fuit est pire que pas de compteur : il
// affiche des clients qui n'existent plus, exactement le mensonge que cette
// sonde existe pour éviter. Les deux chemins de fermeture sont donc exercés
// séparément, sur une VRAIE socket TCP (app.inject() est inutilisable sur une
// route @Sse(), mais reste employé ici pour lire /health).
describe('sseStreams — la jauge de flux actifs ne fuit sur aucun chemin de fermeture', () => {
  const previousEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ['REDIS_HOST', 'REDIS_PORT', 'JWT_SECRET', 'SAILS_INTERNAL_URL']) {
      previousEnv[key] = process.env[key];
    }
    FakeIoRedis.instances = [];
    process.env.REDIS_HOST = '127.0.0.1';
    process.env.REDIS_PORT = '6379';
    process.env.JWT_SECRET = 'test-secret';
    process.env.SAILS_INTERNAL_URL = 'http://127.0.0.1:1';
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  async function openStream(app: Awaited<ReturnType<typeof buildApp>>, signal?: AbortSignal) {
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address();
    const port = typeof address === 'object' && address ? address.port : address;
    const token = signJwt({ userId: 'u1' }, 'test-secret', { algorithm: 'HS256' });
    const res = await fetch(`http://127.0.0.1:${port}/api/events`, {
      headers: { cookie: `token=${token}` },
      signal,
    });
    expect(res.status).toBe(200);
    return res;
  }

  async function readHealth(app: Awaited<ReturnType<typeof buildApp>>) {
    const res = await app.inject({ method: 'GET', url: '/health' });
    return res.json() as { sseStreams: { opened: number; active: number } };
  }

  // Chemin `complete` : le flux est fermé par le SERVEUR
  // (takeUntil(unavailable$) sur incident Redis).
  //
  // Contrefactuel vérifié : retirer `finalize(() => this.streams.closed())` de
  // buildStream() → `expected { opened: 1, active: 1 } to deeply equal
  // { opened: 1, active: 0 }`.
  it('décrémente quand le serveur ferme le flux (Redis injoignable)', async () => {
    const app = await buildApp({ connectRedis: true });
    const res = await openStream(app);

    const reader = res.body!.getReader();
    await reader.read();
    expect((await readHealth(app)).sseStreams).toEqual({ opened: 1, active: 1, resumeAttempts: 0 });

    FakeIoRedis.instances[0].emit('reconnecting', 1000);

    let done = false;
    for (let attempt = 0; attempt < 20 && !done; attempt++) {
      // eslint-disable-next-line no-await-in-loop
      const chunk = await reader.read();
      done = chunk.done;
    }
    expect(done).toBe(true);

    expect((await readHealth(app)).sseStreams).toEqual({ opened: 1, active: 0, resumeAttempts: 0 });

    await app.close();
  }, 10_000);

  // Chemin `onClose` : le CLIENT s'en va. C'est le chemin DOMINANT en
  // production — chaque fermeture d'onglet, chaque navigation. Sans ce test,
  // un compteur pourrait fuir sur le seul chemin qui se produit vraiment,
  // tout en paraissant correct sur celui qui ne survient qu'en incident.
  //
  // Même contrefactuel, autre chemin de code côté Nest
  // (router-response-controller.js : `onClose` → `subscription.unsubscribe()`,
  // et non le handler `complete`).
  it('décrémente quand le client ferme la connexion', async () => {
    const app = await buildApp({ connectRedis: true });
    const abortController = new AbortController();
    const res = await openStream(app, abortController.signal);

    const reader = res.body!.getReader();
    await reader.read();
    expect((await readHealth(app)).sseStreams).toEqual({ opened: 1, active: 1, resumeAttempts: 0 });

    abortController.abort();

    // La fermeture côté serveur est asynchrone (événement 'close' de la
    // socket) : on sonde plutôt que de supposer un délai.
    let active = 1;
    for (let attempt = 0; attempt < 40 && active !== 0; attempt++) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, 50));
      // eslint-disable-next-line no-await-in-loop
      active = (await readHealth(app)).sseStreams.active;
    }
    expect(active).toBe(0);

    await app.close();
  }, 10_000);
});
