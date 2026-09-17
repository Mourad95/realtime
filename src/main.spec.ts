import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Logger } from '@nestjs/common';
import { buildApp, registerSseHeaders, bootstrap } from './main';

// buildApp() exige JWT_SECRET depuis le fix round 1 (finding "JWT_SECRET
// absent : 401 silencieux") — sans ce fixture, TOUS les appels buildApp() de
// ce fichier échoueraient avant même d'atteindre le comportement qu'ils
// testent. 'test-secret' est une chaîne locale sans lien avec un secret réel
// (même convention que snapshot.client.spec.ts / events.controller.spec.ts).
const previousJwtSecret = { value: undefined as string | undefined };

beforeEach(() => {
  previousJwtSecret.value = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'test-secret';
});

afterEach(() => {
  if (previousJwtSecret.value === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = previousJwtSecret.value;
});

describe('bootstrap', () => {
  it('expose /health', async () => {
    // connectRedis: false est un choix explicite du test (fix round 1,
    // finding 2) : /health ne dépend pas de Redis, donc ce test n'a pas à
    // dépendre d'un serveur Redis joignable. Le chemin connectRedis: true
    // est exercé séparément par src/redis-microservice.spec.ts.
    const app = await buildApp({ connectRedis: false });
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('refuse de démarrer sans REDIS_HOST quand connectRedis reste à sa valeur par défaut', async () => {
    const previous = process.env.REDIS_HOST;
    delete process.env.REDIS_HOST;
    try {
      await expect(buildApp()).rejects.toThrow(/REDIS_HOST/);
    } finally {
      if (previous === undefined) {
        delete process.env.REDIS_HOST;
      } else {
        process.env.REDIS_HOST = previous;
      }
    }
  });

  // Mineur (revue finale de branche) : ce garde vivait auparavant APRÈS
  // `NestFactory.create()` + `app.enableShutdownHooks()` — un `buildApp()`
  // qui rejetait sur REDIS_HOST manquant laissait donc une application Nest
  // à moitié construite, avec `enableShutdownHooks()` déjà posé (listener
  // process sur SIGTERM/SIGINT/...), jamais fermée (`app` n'existe pas côté
  // appelant au moment du throw, `app.close()` est donc impossible à
  // invoquer — la seule voie qui retire ces listeners, voir
  // `unsubscribeFromProcessSignals()` dans @nestjs/core). Remonté avant
  // `NestFactory.create()`, ce test vérifie l'ABSENCE de fuite en comptant
  // les listeners `SIGTERM` du process avant/après un rejet.
  //
  // Contrefactuel vérifié (cf. FINAL-fix-report.md) : en redéplaçant le
  // garde REDIS_HOST APRÈS `app.enableShutdownHooks()` (position d'avant ce
  // fix), ce test échoue avec :
  //   AssertionError: expected 2 to be 1 // Object.is equality
  it('ne laisse fuir aucun listener de signal quand REDIS_HOST manque (mineur revue finale : app non fermée)', async () => {
    const before = process.listenerCount('SIGTERM');
    const previous = process.env.REDIS_HOST;
    delete process.env.REDIS_HOST;
    try {
      await expect(buildApp()).rejects.toThrow(/REDIS_HOST/);
    } finally {
      if (previous === undefined) {
        delete process.env.REDIS_HOST;
      } else {
        process.env.REDIS_HOST = previous;
      }
    }
    expect(process.listenerCount('SIGTERM')).toBe(before);
  });

  // Fix round 1, finding Important : sans ce garde, un déploiement où
  // JWT_SECRET est absent démarre silencieusement (/health à 200) tout en
  // renvoyant 401 sur CHAQUE connexion à /api/events, indiscernable d'un
  // cookie légitimement absent — même défaut que celui que REDIS_HOST évite
  // déjà ci-dessus, sur l'unique chemin fonctionnel de ce service.
  // Inconditionnel (contrairement à REDIS_HOST) : /api/events est câblé dans
  // AppModule quel que soit `connectRedis`, donc vérifié avec
  // `connectRedis: false` ici pour isoler la propriété du chemin Redis.
  it('refuse de démarrer sans JWT_SECRET, même avec connectRedis: false', async () => {
    delete process.env.JWT_SECRET;
    await expect(buildApp({ connectRedis: false })).rejects.toThrow(/JWT_SECRET/);
  });
});

// Mineur (revue finale de branche) : bootstrap() remontait un échec de
// démarrage en rejet de promesse non capturé plutôt qu'en `logger.fatal` +
// `exit(1)`. Sans CI et avec déploiement manuel sur cet hôte, cette trace
// est le seul signal d'un démarrage raté. `process.exit` est mocké (jamais
// laissé réellement terminer le worker vitest) ; JWT_SECRET absent déclenche
// le même garde que `buildApp()` déjà verrouillé plus haut.
describe('bootstrap() — échec de démarrage (mineur revue finale)', () => {
  // Contrefactuel vérifié (cf. FINAL-fix-report.md) : en retirant le
  // try/catch de bootstrap() (retour à `const app = await buildApp(); ...`
  // sans garde), ce test échoue avec :
  //   AssertionError: expected "spy" to be called with arguments: [ 1 ]
  //   Number of calls: 0
  // (la promesse rejette silencieusement, aucun `process.exit` n'est appelé
  // — l'échec ne serait visible que comme une trace Node générique).
  it('appelle logger.fatal puis process.exit(1) quand buildApp() rejette', async () => {
    delete process.env.JWT_SECRET;
    const fatalSpy = vi.spyOn(Logger.prototype, 'fatal').mockImplementation(() => undefined);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

    await bootstrap();

    expect(fatalSpy).toHaveBeenCalledWith(expect.stringMatching(/JWT_SECRET/), expect.anything());
    expect(exitSpy).toHaveBeenCalledWith(1);

    fatalSpy.mockRestore();
    exitSpy.mockRestore();
  });
});

describe('registerSseHeaders', () => {
  // Test unitaire de la fonction elle-même, découplé d'un vrai serveur
  // Fastify : capture le handler passé à addHook('onSend', ...) et l'invoque
  // directement avec un req/reply factices.
  //
  // Contrefactuel vérifié manuellement : en retirant l'un des deux appels
  // `reply.header(...)`, ce test échoue avec :
  //   AssertionError: expected [ [ 'Cache-Control', 'no-cache, no-store' ] ] to equal [ [ 'Cache-Control', ... ], [ 'X-Accel-Buffering', 'no' ] ]
  it("pose Cache-Control et X-Accel-Buffering pour une URL /api/events", () => {
    let onSend: ((req: { url: string }, reply: { header(n: string, v: string): void }, payload: unknown, done: (e?: Error) => void) => void) | undefined;
    const fakeApp = {
      getHttpAdapter: () => ({
        getInstance: () => ({
          addHook: (name: string, fn: typeof onSend) => {
            if (name === 'onSend') onSend = fn;
          },
        }),
      }),
    };

    registerSseHeaders(fakeApp as never);

    const calls: [string, string][] = [];
    const done = vi.fn<() => void>();
    onSend?.({ url: '/api/events' }, { header: (n, v) => calls.push([n, v]) }, 'payload', done);

    expect(calls).toEqual([
      ['Cache-Control', 'no-cache, no-store'],
      ['X-Accel-Buffering', 'no'],
    ]);
    expect(done).toHaveBeenCalledOnce();
  });

  // Contrefactuel vérifié manuellement : en retirant le garde `if
  // (req.url.startsWith('/api/events'))`, ce test échoue avec :
  //   AssertionError: expected [ [ 'Cache-Control', 'no-cache, no-store' ], [ 'X-Accel-Buffering', 'no' ] ] to equal []
  // (les en-têtes fuiraient vers toutes les routes, y compris /health).
  it("ne pose rien pour une URL hors /api/events", () => {
    let onSend: ((req: { url: string }, reply: { header(n: string, v: string): void }, payload: unknown, done: (e?: Error) => void) => void) | undefined;
    const fakeApp = {
      getHttpAdapter: () => ({
        getInstance: () => ({
          addHook: (name: string, fn: typeof onSend) => {
            if (name === 'onSend') onSend = fn;
          },
        }),
      }),
    };

    registerSseHeaders(fakeApp as never);

    const calls: [string, string][] = [];
    const done = vi.fn<() => void>();
    onSend?.({ url: '/health' }, { header: (n, v) => calls.push([n, v]) }, 'payload', done);

    expect(calls).toEqual([]);
    expect(done).toHaveBeenCalledOnce();
  });

  // Preuve d'intégration, sur l'application réelle et une VRAIE connexion
  // TCP (`app.listen()` + `fetch()`, pas `app.inject()`) : la réponse
  // d'échec d'authentification (cookie absent → UnauthorizedException, un
  // corps JSON classique qui passe par le pipeline Fastify normal, onSend
  // inclus) porte bien les deux en-têtes. C'est le chemin où ce hook n'est
  // PAS redondant avec le comportement par défaut de NestJS : le flux SSE
  // réussi, lui, reçoit ces en-têtes directement de
  // `SseStream.commitHeaders()` (@nestjs/core/router/sse-stream.js), qui
  // écrit sur la réponse Node brute et contourne entièrement le pipeline
  // Fastify — vérifié en lisant ce fichier, pas supposé.
  //
  // ⚠️ `app.inject()` (light-my-request) est délibérément ÉVITÉ ici : sous
  // inject, `SseStream`'s constructor (@nestjs/core/router/sse-stream.js)
  // appelle inconditionnellement `req.socket.setKeepAlive(true)` — AVANT
  // même de regarder si le handler a jeté — et le socket simulé par
  // light-my-request n'implémente pas cette méthode. Le TypeError qui en
  // résulte est rattrapé par le ExceptionsHandler générique de Nest, qui
  // produit un 500 SANS aucun des deux en-têtes attendus (vérifié
  // manuellement : `app.inject()` sur cette même route donne un statut ≠
  // 200 par ACCIDENT — un 500 générique, pas le 401 attendu — et le header
  // x-accel-buffering ABSENT ; un test qui se contenterait de `!== 200` sur
  // inject() serait donc vert pour la mauvaise raison). Une vraie socket
  // TCP (`app.listen()`) implémente `setKeepAlive`, donc n'a pas ce défaut.
  //
  // Contrefactuel vérifié manuellement : en retirant l'appel à
  // `registerSseHeaders(app)` dans buildApp(), ce test échoue avec :
  //   AssertionError: the given combination of arguments (null and string)
  //   is invalid for this assertion. You can use an array, a map, an
  //   object, a set, a string, or a weakset instead of a string
  // (la réponse 401 n'a alors plus AUCUN de ces deux en-têtes — le header
  // `cache-control` devient `null`, ce que `.toContain()` refuse même de
  // comparer ; la réponse garde son Content-Type JSON par défaut, rien
  // d'autre).
  it("pose les en-têtes même sur la réponse d'échec d'authentification de /api/events (vraie socket TCP)", async () => {
    const app = await buildApp({ connectRedis: false });
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address();
    const port = typeof address === 'object' && address ? address.port : address;

    const res = await fetch(`http://127.0.0.1:${port}/api/events`);

    expect(res.status).toBe(401);
    expect(res.headers.get('cache-control')).toContain('no-cache');
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(res.headers.get('x-accel-buffering')).toBe('no');

    await app.close();
  });
});
