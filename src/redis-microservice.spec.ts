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

  beforeEach(() => {
    FakeIoRedis.instances = [];
    process.env.REDIS_HOST = '127.0.0.1';
    process.env.REDIS_PORT = '6379';
  });

  afterEach(() => {
    if (previousRedisHost === undefined) delete process.env.REDIS_HOST;
    else process.env.REDIS_HOST = previousRedisHost;

    if (previousRedisPort === undefined) delete process.env.REDIS_PORT;
    else process.env.REDIS_PORT = previousRedisPort;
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
});
