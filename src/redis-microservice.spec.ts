import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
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
  });

  it('démarre réellement le microservice Redis (pas seulement la branche HTTP)', async () => {
    const app = await buildApp({ connectRedis: true });

    // Preuve que connectMicroservice + startAllMicroservices ont vraiment
    // instancié des clients Redis (pub + sub), pas juste "n'a pas jeté" :
    expect(FakeIoRedis.instances).toHaveLength(2);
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

    expect(FakeIoRedis.instances).toHaveLength(2);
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

    expect(FakeIoRedis.instances).toHaveLength(2);
    for (const instance of FakeIoRedis.instances) {
      expect(instance.options.username).toBeUndefined();
    }
    await app.close();
  });
});
