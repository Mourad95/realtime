import 'reflect-metadata';
import { Logger, Module } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONFIG } from './app.module';
import {
  AssistantController,
  ASSISTANT,
  type AppendHandler,
  type AppliedHandler,
  type ConversationHandler,
  type ConversationsHandler,
  type EraseHandler,
  type FeedbackHandler,
  type QuotaHandler,
  type RemoveHandler,
  type RouteHandler,
  type ScoreAnalyzeHandler,
  type ScoreEditHandler,
  type UndoneHandler,
} from './assistant.controller';
import { MAX_TOKENS } from './anthropic';
import { NOTES_ENTRIES } from './context/context';
import { BODY_LIMIT, bootstrap, buildApp } from './main';
import { MEMORY_MAX } from './memory';
import { MEMORY_BYTES } from './memory-schema';
import { bodySchema } from './service';

/**
 * Le plus gros corps valide : chaque champ à la borne du schéma, en caractères de trois octets là où le schéma compte des
 * caractères, notes lues au plafond, une écriture de MAX_TOKENS jetons (4 caractères chacun) dans la relance, et la
 * mémoire commune à ses six entrées, remplie d'écritures jusqu'à sa borne en octets.
 */
function largestBody() {
  const wide = (length: number) => '音'.repeat(length);
  const ascii = (length: number) => 'x'.repeat(length);
  const write = [{ command: 'write_notes', params: { part: 1, staff: 1, bars: [{ measure: 1, notes: ascii(MAX_TOKENS * 4) }] } }];
  const bar = `${Array.from({ length: 7 }, (_, index) => `${index + 1}@${index + 1}:C4/q`).join(' ')} …`;
  const part = { name: wide(200), type: ascii(16), clefs: Array(4).fill(ascii(16)), tab: { mode: ascii(16), tuning: ascii(64), capo: 24 }, hidden: false, added: true };
  const context = {
    title: wide(200),
    composer: wide(200),
    time: { beats: 64, beatType: 64 },
    tempo: { bpm: 1000, beatUnit: ascii(16), dotted: false },
    keyFifths: -7,
    measureCount: 10_000,
    parts: Array(64).fill(part),
    selection: { notes: 1_000_000, fromMeasure: 10_000, toMeasure: 10_000, parts: Array(64).fill(64) },
    notes: Array.from({ length: NOTES_ENTRIES }, () => ({ measure: 10_000, part: 64, staff: 4, text: bar })),
  };
  const entries = (notes: number) => Array.from({ length: MEMORY_MAX }, () => ({ request: wide(300), commands: [{ ...write[0]!, params: { ...write[0]!.params, bars: [{ measure: 1, notes: ascii(notes) }] } }] }));
  let notes = Math.floor(MEMORY_BYTES / MEMORY_MAX);
  while (Buffer.byteLength(JSON.stringify(entries(notes))) > MEMORY_BYTES) notes -= 1;
  const history = entries(notes);
  const journal = { conversationId: '00000000-0000-4000-8000-000000000001', lang: 'zh-Hant', app: ascii(32) };
  return { catalogVersion: '0123abcd', partKinds: Array(64).fill(ascii(32)), context, history, request: wide(300), requestId: '00000000-0000-4000-8000-000000000000', retry: { commands: write, error: 'write_refused_write_real_notes_that_fit_each_bar' }, ...journal };
}

const handle = vi.fn<ScoreEditHandler>();
const quota = vi.fn<QuotaHandler>();
const applied = vi.fn<AppliedHandler>();
const undone = vi.fn<UndoneHandler>();
const scoreAnalyze = vi.fn<ScoreAnalyzeHandler>();
const route = vi.fn<RouteHandler>();
const feedback = vi.fn<FeedbackHandler>();
const conversations = vi.fn<ConversationsHandler>();
const conversation = vi.fn<ConversationHandler>();
const appendMessages = vi.fn<AppendHandler>();
const removeConversation = vi.fn<RemoveHandler>();
const erase = vi.fn<EraseHandler>();
const historyHandlers = [conversations, conversation, appendMessages, removeConversation, erase];

// Les specs sont hors du tsconfig : pas de syntaxe de décorateur ici, le décorateur s'applique en appel.
class TestModule {}
Module({
  controllers: [AssistantController],
  providers: [
    { provide: CONFIG, useValue: { port: 0 } },
    { provide: ASSISTANT, useValue: { scoreEdit: handle, quota, applied, undone, scoreAnalyze, route, feedback, conversations, conversation, appendMessages, removeConversation, erase } },
  ],
})(TestModule);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  handle.mockReset();
  quota.mockReset();
  applied.mockReset();
  undone.mockReset();
  scoreAnalyze.mockReset();
  route.mockReset();
  feedback.mockReset();
  for (const handler of historyHandlers) handler.mockReset();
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

  it('POST score-analyze rend le statut et le corps du service, cookie relayé', async () => {
    scoreAnalyze.mockResolvedValue({ status: 503, body: { error: 'assistant_unavailable' } });
    const app = await buildApp(TestModule);
    const res = await app.inject({ method: 'POST', url: '/api/assistant/score-analyze', headers: { cookie: 'token=abc' }, payload: { question: 'x' } });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'assistant_unavailable' });
    expect(scoreAnalyze).toHaveBeenCalledWith({ question: 'x' }, 'token=abc');
    expect(handle).not.toHaveBeenCalled();
    await app.close();
  });

  it('POST route rend le statut et le corps de l’aiguilleur, cookie relayé', async () => {
    route.mockResolvedValue({ status: 429, body: { error: 'rate_limited', reason: 'quota_hour', resetsAt: '2026-11-05T11:00:00.000Z' } });
    const app = await buildApp(TestModule);
    const res = await app.inject({ method: 'POST', url: '/api/assistant/route', headers: { cookie: 'token=abc' }, payload: { request: 'x' } });
    expect(res.statusCode).toBe(429);
    expect(res.json()).toEqual({ error: 'rate_limited', reason: 'quota_hour', resetsAt: '2026-11-05T11:00:00.000Z' });
    expect(route).toHaveBeenCalledWith({ request: 'x' }, 'token=abc');
    expect(handle).not.toHaveBeenCalled();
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

  it('POST undone rend le statut du service, cookie relayé', async () => {
    undone.mockResolvedValue({ status: 200, body: {} });
    const app = await buildApp(TestModule);
    const res = await app.inject({ method: 'POST', url: '/api/assistant/undone', headers: { cookie: 'token=abc' }, payload: { requestId: 'r1' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({});
    expect(undone).toHaveBeenCalledWith({ requestId: 'r1' }, 'token=abc');
    await app.close();
  });

  it('POST feedback rend le statut et le corps du service, cookie relayé', async () => {
    feedback.mockResolvedValue({ status: 200, body: { recorded: true } });
    const app = await buildApp(TestModule);
    const res = await app.inject({ method: 'POST', url: '/api/assistant/feedback', headers: { cookie: 'token=abc' }, payload: { requestId: 'r1', vote: 'up' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ recorded: true });
    expect(feedback).toHaveBeenCalledWith({ requestId: 'r1', vote: 'up' }, 'token=abc');
    await app.close();
  });

  it('GET conversations rend la liste du service, scoreId et cookie relayés', async () => {
    conversations.mockResolvedValue({ status: 200, body: { conversations: [] } });
    const app = await buildApp(TestModule);
    const res = await app.inject({ method: 'GET', url: '/api/assistant/conversations?scoreId=s1', headers: { cookie: 'token=abc' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ conversations: [] });
    expect(conversations).toHaveBeenCalledWith('s1', 'token=abc');
    await app.close();
  });

  it('GET conversations/:id rend le statut du service, id relayé', async () => {
    conversation.mockResolvedValue({ status: 404, body: { error: 'not_found' } });
    const app = await buildApp(TestModule);
    const res = await app.inject({ method: 'GET', url: '/api/assistant/conversations/c1', headers: { cookie: 'token=abc' } });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'not_found' });
    expect(conversation).toHaveBeenCalledWith('c1', 'token=abc');
    await app.close();
  });

  it('POST conversations/:id/messages rend 200 et le compte de demandes, corps relayé', async () => {
    appendMessages.mockResolvedValue({ status: 200, body: { requests: 2, updatedAt: new Date('2026-11-11T10:00:00Z') } });
    const app = await buildApp(TestModule);
    const res = await app.inject({ method: 'POST', url: '/api/assistant/conversations/c1/messages', headers: { cookie: 'token=abc' }, payload: { scoreId: 's1' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ requests: 2, updatedAt: '2026-11-11T10:00:00.000Z' });
    expect(appendMessages).toHaveBeenCalledWith('c1', { scoreId: 's1' }, 'token=abc');
    await app.close();
  });

  it('DELETE conversations/:id rend 204 sans corps ; un refus garde son statut', async () => {
    removeConversation.mockResolvedValueOnce({ status: 204, body: undefined });
    const app = await buildApp(TestModule);
    const res = await app.inject({ method: 'DELETE', url: '/api/assistant/conversations/c1', headers: { cookie: 'token=abc' } });
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect(removeConversation).toHaveBeenCalledWith('c1', 'token=abc');
    removeConversation.mockResolvedValueOnce({ status: 429, body: { error: 'rate_limited', resetsAt: '2026-11-11T11:00:00.000Z' } });
    const refused = await app.inject({ method: 'DELETE', url: '/api/assistant/conversations/c1' });
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toEqual({ error: 'rate_limited', resetsAt: '2026-11-11T11:00:00.000Z' });
    await app.close();
  });

  it('POST internal/erase relaie le corps et l’en-tête x-internal-secret, et rend le statut du service', async () => {
    erase.mockResolvedValueOnce({ status: 200, body: { removed: { conversations: 2, journal: 5, quota: 3, notes: 1 } } });
    const app = await buildApp(TestModule);
    const res = await app.inject({ method: 'POST', url: '/api/assistant/internal/erase', headers: { 'x-internal-secret': 'clef' }, payload: { userId: 'u1' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ removed: { conversations: 2, journal: 5, quota: 3, notes: 1 } });
    expect(erase).toHaveBeenCalledWith({ userId: 'u1' }, 'clef');
    erase.mockResolvedValueOnce({ status: 401, body: { error: 'unauthenticated' } });
    const refused = await app.inject({ method: 'POST', url: '/api/assistant/internal/erase', payload: { userId: 'u1' } });
    expect(refused.statusCode).toBe(401);
    expect(erase).toHaveBeenLastCalledWith({ userId: 'u1' }, undefined);
    await app.close();
  });

  it("laisse passer une relance de cinq réécritures de seize mesures, contexte en plus", async () => {
    const app = await buildApp(TestModule);
    const res = await app.inject({ method: 'POST', url: '/api/assistant/score-edit', headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ request: 'x'.repeat(5 * 16 * 400 + 6000) }) });
    expect(res.statusCode).not.toBe(413);
    await app.close();
  });

  it("laisse passer le plus gros corps que le schéma admet : contexte, notes, relance et historique à leurs bornes", async () => {
    const body = largestBody();
    expect(bodySchema.safeParse(body).success).toBe(true);
    const app = await buildApp(TestModule);
    const res = await app.inject({ method: 'POST', url: '/api/assistant/score-edit', headers: { 'content-type': 'application/json' }, payload: JSON.stringify(body) });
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
