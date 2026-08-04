import { describe, it, expect } from 'vitest';
import { buildApp } from './main';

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
});
