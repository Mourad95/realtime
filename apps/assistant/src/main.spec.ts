import 'reflect-metadata';
import { Logger, Module } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONFIG } from './app.module';
import { AssistantController, ASSISTANT, type AppliedHandler, type QuotaHandler, type ScoreEditHandler } from './assistant.controller';
import { MAX_TOKENS } from './anthropic';
import { NOTES_ENTRIES, NOTES_MAX } from './context/context';
import { BODY_LIMIT, bootstrap, buildApp } from './main';

const handle = vi.fn<ScoreEditHandler>();
const quota = vi.fn<QuotaHandler>();
const applied = vi.fn<AppliedHandler>();

// Les specs sont hors du tsconfig : pas de syntaxe de décorateur ici, le décorateur s'applique en appel.
class TestModule {}
Module({
  controllers: [AssistantController],
  providers: [
    { provide: CONFIG, useValue: { port: 0 } },
    { provide: ASSISTANT, useValue: { scoreEdit: handle, quota, applied } },
  ],
})(TestModule);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  handle.mockReset();
  quota.mockReset();
  applied.mockReset();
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
    handle.mockResolvedValue({ status: 503, body: { error: 'assistant_paused' } });
    const app = await buildApp(TestModule);
    const res = await app.inject({ method: 'POST', url: '/api/assistant/score-edit', headers: { cookie: 'token=abc' }, payload: { request: 'x' } });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'assistant_paused' });
    expect(handle).toHaveBeenCalledWith({ request: 'x' }, 'token=abc');
    await app.close();
  });

  it('GET quota rend le compteur du service, cookie relayé', async () => {
    const body = { plan: 'solo' as const, limit: 100, used: 37, renewsAt: '2026-11-18T09:30:00.000Z' };
    quota.mockResolvedValue({ status: 200, body });
    const app = await buildApp(TestModule);
    const res = await app.inject({ method: 'GET', url: '/api/assistant/quota', headers: { cookie: 'token=abc' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(body);
    expect(quota).toHaveBeenCalledWith('token=abc');
    await app.close();
  });

  it('POST applied rend le statut et la jauge du service, cookie relayé', async () => {
    const body = { plan: 'solo' as const, limit: 100, used: 38, renewsAt: '2026-11-18T09:30:00.000Z' };
    applied.mockResolvedValue({ status: 200, body });
    const app = await buildApp(TestModule);
    const res = await app.inject({ method: 'POST', url: '/api/assistant/applied', headers: { cookie: 'token=abc' }, payload: { requestId: 'r1' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(body);
    expect(applied).toHaveBeenCalledWith({ requestId: 'r1' }, 'token=abc');
    await app.close();
  });

  it("laisse passer une relance de cinq réécritures de seize mesures, contexte en plus", async () => {
    const app = await buildApp(TestModule);
    const res = await app.inject({ method: 'POST', url: '/api/assistant/score-edit', headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ request: 'x'.repeat(5 * 16 * 400 + 6000) }) });
    expect(res.statusCode).not.toBe(413);
    await app.close();
  });

  it("laisse passer une relance d'écriture au plus long : notes lues au plafond, écriture de MAX_TOKENS jetons, deux tours d'historique pareils", async () => {
    const app = await buildApp(TestModule);
    // Les notes dans leur forme JSON réelle, aux plafonds ; 4 caractères par jeton de sortie, 6 000 pour le reste du contexte.
    const notes = Array.from({ length: NOTES_ENTRIES }, () => ({ measure: 9999, part: 99, staff: 9, text: 'x'.repeat(Math.ceil(NOTES_MAX / NOTES_ENTRIES)) }));
    const res = await app.inject({ method: 'POST', url: '/api/assistant/score-edit', headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ notes, request: 'x'.repeat(3 * MAX_TOKENS * 4 + 6000) }) });
    expect(res.statusCode).not.toBe(413);
    await app.close();
  });

  it('refuse un corps au-delà de la borne sans appeler le service', async () => {
    const app = await buildApp(TestModule);
    const res = await app.inject({ method: 'POST', url: '/api/assistant/score-edit', headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ request: 'x'.repeat(BODY_LIMIT) }) });
    expect(res.statusCode).toBe(413);
    expect(handle).not.toHaveBeenCalled();
    await app.close();
  });

  it('un arrêt (SIGTERM) laisse finir la demande en vol, puis ferme sa connexion keep-alive : l\'arrêt aboutit', async () => {
    let started!: () => void;
    const inFlight = new Promise<void>((resolve) => (started = resolve));
    handle.mockImplementation(async () => {
      started();
      await new Promise((resolve) => setTimeout(resolve, 300));
      return { status: 503, body: { error: 'assistant_paused' } };
    });
    const app = await buildApp(TestModule);
    await app.listen(0, '127.0.0.1');
    const response = fetch(`${await app.getUrl()}/api/assistant/score-edit`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ request: 'x' }) });
    await inFlight;
    const closing = app.close();
    const res = await response;
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'assistant_paused' });
    await closing;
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
