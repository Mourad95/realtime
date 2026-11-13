import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRequire } from 'node:module';
import { sign as signJwt } from 'jsonwebtoken';
import { buildApp } from '../main';
import { SESSION_RECHECK_MS } from './session-recheck.interceptor';
import { WEB_SESSION_MAX_AGE_MS, revokedSessionKey, sessionsCutoffKey } from './web-session';

// Même double que les specs du transport (test/fixtures/patch-ioredis-require.cjs).
// Le lecteur des marqueurs se reconnaît à ses options (marker-reader.ts), pas à
// son rang parmi les clients créés.
interface FakeClient {
  options: Record<string, unknown>;
  values: Map<string, string>;
  get: (key: string) => Promise<string | null>;
}
const require = createRequire(import.meta.url);
const FakeIoRedis: { instances: FakeClient[] } = require('../../test/fixtures/fake-ioredis.cjs');

const ENV_KEYS = ['REDIS_HOST', 'REDIS_PORT', 'JWT_SECRET', 'SAILS_INTERNAL_URL'] as const;
const previousEnv: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};

beforeEach(() => {
  for (const key of ENV_KEYS) previousEnv[key] = process.env[key];
  FakeIoRedis.instances = [];
  process.env.REDIS_HOST = '127.0.0.1';
  process.env.REDIS_PORT = '6379';
  // Chaîne locale de test, sans lien avec un secret réel.
  process.env.JWT_SECRET = 'test-secret';
  // Rien n'écoute : le snapshot dégrade vite, aucun hub/api requis.
  process.env.SAILS_INTERNAL_URL = 'http://127.0.0.1:1';
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = previousEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function openEvents(token: string, seed: (reader: FakeClient) => void = () => undefined) {
  const app = await buildApp({ connectRedis: true });
  const reader = FakeIoRedis.instances.find((client) => client.options.enableOfflineQueue === false);
  if (reader === undefined) throw new Error('lecteur des marqueurs non créé');
  seed(reader);
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address();
  const port = typeof address === 'object' && address ? address.port : address;
  const abort = new AbortController();
  const res = await fetch(`http://127.0.0.1:${port}/api/events`, { headers: { cookie: `token=${token}` }, signal: abort.signal });
  const body = res.headers.get('content-type')?.includes('json') ? ((await res.json()) as unknown) : null;
  abort.abort();
  await app.close();
  return { status: res.status, body };
}

const sessionToken = (claims: Record<string, unknown> = {}) =>
  signJwt({ userId: 'u1', authAt: Date.now() - 60_000, sid: 's1', ...claims }, 'test-secret');

describe('GET /api/events — session web (wiki ADR-0047)', () => {
  it('ouvre le flux d’une session vivante', async () => {
    const { status } = await openEvents(sessionToken());

    expect(status).toBe(200);
  }, 10_000);

  it('refuse une session révoquée : 401', async () => {
    const { status } = await openEvents(sessionToken(), (reader) => reader.values.set(revokedSessionKey('s1'), '1'));

    expect(status).toBe(401);
  }, 10_000);

  it('refuse une session coupée par « déconnecter tous les appareils » : 401', async () => {
    const { status } = await openEvents(sessionToken(), (reader) =>
      reader.values.set(sessionsCutoffKey('u1'), String(Date.now())),
    );

    expect(status).toBe(401);
  }, 10_000);

  it('refuse un jeton au-delà de 30 jours, même avec un exp lointain : 401', async () => {
    const authAt = Date.now() - WEB_SESSION_MAX_AGE_MS - 1;
    const { status } = await openEvents(sessionToken({ authAt, exp: Math.floor(Date.now() / 1000) + 3600 }));

    expect(status).toBe(401);
  }, 10_000);

  it('répond 503 quand les marqueurs sont illisibles', async () => {
    const { status } = await openEvents(sessionToken(), (reader) => {
      reader.get = () => Promise.reject(new Error("Stream isn't writeable and enableOfflineQueue options is false"));
    });

    expect(status).toBe(503);
  }, 10_000);

  it('refuse un jeton d’audience mobile, comme hub/api : 401', async () => {
    const { status } = await openEvents(signJwt({ userId: 'u1', aud: 'pianogo-mobile' }, 'test-secret'));

    expect(status).toBe(401);
  }, 10_000);

  it('garde le 401 d’un cookie absent ou forgé', async () => {
    const { status } = await openEvents(signJwt({ userId: 'u1' }, 'un-autre-secret'));

    expect(status).toBe(401);
  }, 10_000);

  it.each([
    ['révoquée', (reader: FakeClient) => reader.values.set(revokedSessionKey('s1'), '1')],
    [
      'coupée par « déconnecter tous les appareils »',
      (reader: FakeClient) => reader.values.set(sessionsCutoffKey('u1'), String(Date.now())),
    ],
  ])('ferme au recontrôle suivant un flux ouvert dont la session est %s', async (_label, revoke) => {
    // Seul setInterval est simulé : le recontrôle (rxjs interval) avance à la
    // demande, le serveur HTTP et fetch gardent leurs vrais délais.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const app = await buildApp({ connectRedis: true });
    const abort = new AbortController();
    try {
      const reader = FakeIoRedis.instances.find((client) => client.options.enableOfflineQueue === false);
      if (reader === undefined) throw new Error('lecteur des marqueurs non créé');
      await app.listen(0, '127.0.0.1');
      const address = app.getHttpServer().address();
      const port = typeof address === 'object' && address ? address.port : address;
      const res = await fetch(`http://127.0.0.1:${port}/api/events`, {
        headers: { cookie: `token=${sessionToken()}` },
        signal: abort.signal,
      });
      expect(res.status).toBe(200);
      const body = res.body?.getReader();
      if (body === undefined) throw new Error('réponse sans corps');

      // Témoin : un recontrôle sans marqueur laisse le flux ouvert.
      await vi.advanceTimersByTimeAsync(SESSION_RECHECK_MS);
      expect(await endsWithin(body, 200)).toBe(false);

      revoke(reader);
      await vi.advanceTimersByTimeAsync(SESSION_RECHECK_MS);
      expect(await endsWithin(body, 2_000)).toBe(true);
    } finally {
      vi.useRealTimers();
      abort.abort();
      await app.close();
    }
  }, 10_000);
});

/** Lit le flux jusqu'à sa fin ou jusqu'au délai (vrai setTimeout) : vrai s'il s'est terminé. */
async function endsWithin(body: ReadableStreamDefaultReader<Uint8Array>, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    const left = deadline - Date.now();
    if (left <= 0) return false;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'open'>((resolve) => (timer = setTimeout(() => resolve('open'), left)));
    const chunk = await Promise.race([body.read(), timeout]);
    clearTimeout(timer);
    if (chunk === 'open') return false;
    if (chunk.done) return true;
  }
}
