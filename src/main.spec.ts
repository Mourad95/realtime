import { describe, it, expect } from 'vitest';
import { buildApp } from './main';

describe('bootstrap', () => {
  it('expose /health', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    await app.close();
  });
});
