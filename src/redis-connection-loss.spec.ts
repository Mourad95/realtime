import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { sign as signJwt } from 'jsonwebtoken';
import { buildApp } from './main';

// Même double ioredis que redis-microservice.spec.ts / redis-payload-shape.spec.ts
// (voir ces fichiers pour l'explication complète du require() patché au
// niveau Module._load). FakeIoRedis étend EventEmitter : émettre
// 'reconnecting'/'error'/'end' directement dessus reproduit fidèlement les
// écouteurs posés par ServerRedis (registerReconnectListener,
// registerErrorListener, registerEndListener — server-redis.js).
const require = createRequire(import.meta.url);
const FakeIoRedis: {
  instances: Array<{ options: Record<string, unknown>; emit: (event: string, ...args: unknown[]) => boolean }>;
} = require('../test/fixtures/fake-ioredis.cjs');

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
});
