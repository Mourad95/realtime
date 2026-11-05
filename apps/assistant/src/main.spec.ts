import 'reflect-metadata';
import { Logger, Module } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONFIG } from './app.module';
import { AssistantController, SCORE_EDIT, type ScoreEditHandler } from './assistant.controller';
import { BODY_LIMIT, bootstrap, buildApp } from './main';

const handle = vi.fn<ScoreEditHandler>();

// Les specs sont hors du tsconfig : pas de syntaxe de décorateur ici, le décorateur s'applique en appel.
class TestModule {}
Module({
  controllers: [AssistantController],
  providers: [
    { provide: CONFIG, useValue: { port: 0 } },
    { provide: SCORE_EDIT, useValue: handle },
  ],
})(TestModule);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  handle.mockReset();
});

describe('application', () => {
  it('expose /health', async () => {
    const app = await buildApp(TestModule);
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
    await app.close();
  });

  it('POST score-edit rend le statut et le corps du service, cookie relayé', async () => {
    handle.mockResolvedValue({ status: 429, body: { error: 'quota_exceeded' } });
    const app = await buildApp(TestModule);
    const res = await app.inject({ method: 'POST', url: '/api/assistant/score-edit', headers: { cookie: 'token=abc' }, payload: { request: 'x' } });
    expect(res.statusCode).toBe(429);
    expect(res.json()).toEqual({ error: 'quota_exceeded' });
    expect(handle).toHaveBeenCalledWith({ request: 'x' }, 'token=abc');
    await app.close();
  });

  it('refuse un corps au-delà de la borne sans appeler le service', async () => {
    const app = await buildApp(TestModule);
    const res = await app.inject({ method: 'POST', url: '/api/assistant/score-edit', headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ request: 'x'.repeat(BODY_LIMIT) }) });
    expect(res.statusCode).toBe(413);
    expect(handle).not.toHaveBeenCalled();
    await app.close();
  });

  it('bootstrap sort en 1 sur une configuration absente, en ne nommant que les variables', async () => {
    vi.stubEnv('MONGO_URI', '');
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const fatal = vi.spyOn(Logger.prototype, 'fatal').mockImplementation(() => {});
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    await bootstrap();
    expect(exit).toHaveBeenCalledWith(1);
    expect(fatal).toHaveBeenCalledWith(expect.stringContaining('MONGO_URI'));
  });
});
