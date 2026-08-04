import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { sign as signJwt } from 'jsonwebtoken';
import { EventsService } from './events.service';
import { buildApp } from '../main';

// Voir events.controller.spec.ts (buildStream) et
// events.controller.auth.spec.ts (resolveUserId) pour les tests unitaires
// équivalents. 'test-secret' est une chaîne locale sans lien avec un secret
// réel.
const ENV_KEYS = ['JWT_SECRET', 'SAILS_INTERNAL_URL'] as const;
const previousEnv: Record<(typeof ENV_KEYS)[number], string | undefined> = {
  JWT_SECRET: undefined,
  SAILS_INTERNAL_URL: undefined,
};

beforeEach(() => {
  for (const key of ENV_KEYS) previousEnv[key] = process.env[key];
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
});

describe('EventsController — bout en bout, via une vraie connexion TCP', () => {
  // Câble EventsService/T6, SnapshotClient/T7 et EventsController/T8 à
  // travers l'AppModule réel et une vraie socket TCP (`app.listen()` +
  // `fetch()`, PAS `app.inject()` — voir main.spec.ts pour pourquoi
  // `app.inject()` est inutilisable sur une route @Sse() ici).
  // SAILS_INTERNAL_URL pointe vers un port local sans serveur : aucun
  // hub/api réel n'est requis. Ne revérifie pas merge-vs-concat (déjà
  // couvert de façon déterministe par le test dédié de buildStream, avec un
  // snapshot artificiellement retardé — la latence réseau ici est trop
  // rapide et non déterministe pour ça, voir task-8-report.md).
  //
  // Contrefactuel vérifié manuellement : en retirant `EventsController` du
  // tableau `controllers` de AppModule, ce test échoue avec :
  //   AssertionError: expected 404 to be 200
  // (la route n'existe plus — preuve que ce test, contrairement aux tests
  // unitaires de buildStream(), protège le câblage DI réel dans AppModule).
  it('cookie valide → 200, en-têtes SSE, retry sur le premier événement, puis un live réel après connexion', async () => {
    process.env.JWT_SECRET = 'test-secret';
    process.env.SAILS_INTERNAL_URL = 'http://127.0.0.1:1'; // rien n'écoute : échec réseau rapide, pas de hub/api requis

    const app = await buildApp({ connectRedis: false });
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address();
    const port = typeof address === 'object' && address ? address.port : address;

    const token = signJwt({ userId: 'u1' }, 'test-secret');
    const abortController = new AbortController();

    const res = await fetch(`http://127.0.0.1:${port}/api/events`, {
      headers: { cookie: `token=${token}` },
      signal: abortController.signal,
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(res.headers.get('x-accel-buffering')).toBe('no');

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (!buffer.includes('\n\n')) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
    }
    // retry est posé sur le premier événement, quel qu'il soit — ici la
    // toute première trame de la connexion.
    expect(buffer).toContain('retry: 15000');

    // Simule un événement Redis (task 6) arrivant APRÈS l'ouverture de la
    // connexion HTTP, exactement le scénario que merge (et non concat) doit
    // couvrir : le live doit atteindre ce client déjà connecté.
    const events = app.get(EventsService);
    events.emit({ userId: 'u1', name: 'convertStep', data: { step: 7 } });

    buffer = '';
    while (!buffer.includes('convertStep')) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
    }
    expect(buffer).toContain('event: convertStep');
    expect(buffer).toContain('"step":7');

    abortController.abort();
    await app.close();
  }, 10_000);
});
