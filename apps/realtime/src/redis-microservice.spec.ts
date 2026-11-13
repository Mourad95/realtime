import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from './main';

// Import CJS direct (pas 'ioredis') : le patch require() bas niveau (voir
// vitest.config.mts + test/fixtures/patch-ioredis-require.cjs) intercepte
// require('ioredis') pour ce même fichier via le cache CJS de Node, donc
// c'est bien la même instance de double qu'exploite @nestjs/microservices.
const require = createRequire(import.meta.url);
const FakeIoRedis: { instances: Array<{ options: Record<string, unknown> }> } = require(
  '../test/fixtures/fake-ioredis.cjs',
);

describe('microservice Redis (connectMicroservice + startAllMicroservices)', () => {
  const previousRedisHost = process.env.REDIS_HOST;
  const previousRedisPort = process.env.REDIS_PORT;
  const previousJwtSecret = process.env.JWT_SECRET;
  const previousRedisUsername = process.env.REDIS_USERNAME;
  const previousRedisPwd = process.env.REDIS_PWD;
  const previousRedisTls = process.env.REDIS_TLS;
  const previousRedisTlsCaFile = process.env.REDIS_TLS_CA_FILE;

  beforeEach(() => {
    FakeIoRedis.instances = [];
    process.env.REDIS_HOST = '127.0.0.1';
    process.env.REDIS_PORT = '6379';
    // buildApp() exige JWT_SECRET depuis le fix round 1 — chaîne locale de
    // test, sans lien avec un secret réel (même convention qu'ailleurs).
    process.env.JWT_SECRET = 'test-secret';
  });

  afterEach(() => {
    if (previousRedisHost === undefined) delete process.env.REDIS_HOST;
    else process.env.REDIS_HOST = previousRedisHost;

    if (previousRedisPort === undefined) delete process.env.REDIS_PORT;
    else process.env.REDIS_PORT = previousRedisPort;

    if (previousJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousJwtSecret;

    if (previousRedisUsername === undefined) delete process.env.REDIS_USERNAME;
    else process.env.REDIS_USERNAME = previousRedisUsername;

    if (previousRedisPwd === undefined) delete process.env.REDIS_PWD;
    else process.env.REDIS_PWD = previousRedisPwd;

    if (previousRedisTls === undefined) delete process.env.REDIS_TLS;
    else process.env.REDIS_TLS = previousRedisTls;

    if (previousRedisTlsCaFile === undefined) delete process.env.REDIS_TLS_CA_FILE;
    else process.env.REDIS_TLS_CA_FILE = previousRedisTlsCaFile;
  });

  it('démarre réellement le microservice Redis (pas seulement la branche HTTP)', async () => {
    const app = await buildApp({ connectRedis: true });

    // Preuve que connectMicroservice + startAllMicroservices ont vraiment
    // instancié des clients Redis (pub + sub), pas juste "n'a pas jeté" ; le
    // 3ᵉ est le lecteur des marqueurs de session (src/session/marker-reader.ts) :
    expect(FakeIoRedis.instances).toHaveLength(3);
    expect(FakeIoRedis.instances[0]?.options).toMatchObject({ host: '127.0.0.1', port: 6379 });

    // Le HTTP continue de fonctionner en parallèle du microservice.
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);

    await app.close();
  });

  // ACL Redis (hub/api scripts/redis-acl) : realtime s'authentifie sous son
  // propre utilisateur ; ioredis n'envoie `AUTH <user> <pass>` que si
  // `username` est renseigné.
  it('s\'authentifie sous REDIS_USERNAME quand il est fourni', async () => {
    process.env.REDIS_USERNAME = 'realtime';
    process.env.REDIS_PWD = 'test-password';

    const app = await buildApp({ connectRedis: true });

    expect(FakeIoRedis.instances).toHaveLength(3);
    for (const instance of FakeIoRedis.instances) {
      expect(instance.options).toMatchObject({ username: 'realtime', password: 'test-password' });
    }
    await app.close();
  });

  // Le compose de hub/api pose REDIS_USERNAME= (vide) tant qu'aucun
  // utilisateur dédié n'existe : il faut alors rester sur `default`.
  it.each([undefined, ''])('reste sur l\'utilisateur default si REDIS_USERNAME vaut %j', async (value) => {
    if (value === undefined) delete process.env.REDIS_USERNAME;
    else process.env.REDIS_USERNAME = value;

    const app = await buildApp({ connectRedis: true });

    expect(FakeIoRedis.instances).toHaveLength(3);
    for (const instance of FakeIoRedis.instances) {
      expect(instance.options.username).toBeUndefined();
    }
    await app.close();
  });

  it("passe l'AC au transport quand REDIS_TLS=true", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'redis-tls-'));
    writeFileSync(join(dir, 'ca.pem'), 'fixture-ca');
    process.env.REDIS_TLS = 'true';
    process.env.REDIS_TLS_CA_FILE = join(dir, 'ca.pem');

    const app = await buildApp({ connectRedis: true });

    expect(FakeIoRedis.instances).toHaveLength(3);
    for (const instance of FakeIoRedis.instances) {
      const tls = instance.options.tls as { ca: Buffer };
      expect(tls.ca.toString()).toBe('fixture-ca');
      expect(instance.options).not.toHaveProperty('tls.rejectUnauthorized');
    }
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('refuse de démarrer avec REDIS_TLS=true sans AC', async () => {
    process.env.REDIS_TLS = 'true';
    delete process.env.REDIS_TLS_CA_FILE;
    await expect(buildApp({ connectRedis: true })).rejects.toThrow('REDIS_TLS_CA_FILE');
    expect(FakeIoRedis.instances).toHaveLength(0);
  });

  it('reste en clair sans REDIS_TLS', async () => {
    delete process.env.REDIS_TLS;
    const app = await buildApp({ connectRedis: true });
    expect(FakeIoRedis.instances[0]?.options.tls).toBeUndefined();
    await app.close();
  });
});
