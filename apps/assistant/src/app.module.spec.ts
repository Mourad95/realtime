import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import type { Db, MongoClient } from 'mongodb';
import { describe, expect, it, vi } from 'vitest';
import { JournalArchive } from './archive';
import { ArchiveLifecycle, connectMongo, createAlert, createArchive, createAssistant, createFailureLog, createFeedPost, createModel, createVolumeWatch, feedJournal, MongoLifecycle, VolumeLifecycle } from './app.module';
import type { AssistantJournal } from './journal';
import type { AssistantConfig } from './config';

const CONFIG_VALUE: AssistantConfig = {
  mongoUri: 'mongodb://127.0.0.1:1/?serverSelectionTimeoutMS=100',
  db: 'db_assistant',
  hubApiUrl: 'https://hub.test/api',
  anthropicKey: 'sk-test',
  model: 'claude-haiku-5-5',
  monthlyBudgetUsd: 50,
  guideThinking: 'off',
  alertWebhook: 'https://hooks.slack.test/error',
  envTag: 'PREPROD',
  port: 1341,
};

function fakeClient() {
  const createIndex = vi.fn<() => Promise<string>>(async () => 'ok');
  const db = vi.fn<(name: string) => Db>(() => ({ collection: () => ({ createIndex }) }) as unknown as Db);
  const close = vi.fn<() => Promise<void>>(async () => {});
  return { client: { db, close } as unknown as MongoClient, db, createIndex, close };
}

describe('câblage', () => {
  it('connectMongo attend la connexion : un cluster injoignable fait échouer le démarrage', async () => {
    await expect(connectMongo(CONFIG_VALUE)).rejects.toThrow('ECONNREFUSED');
  });

  it('createAssistant lit sa seule base, pose les index, et juge un corps invalide sans appel réseau', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);
    try {
      const { client, db, createIndex } = fakeClient();
      const handlers = await createAssistant(CONFIG_VALUE, client);
      expect(db.mock.calls.map(([name]) => name)).toEqual(['db_assistant']);
      // 5 index du forfait, du budget et du journal, les 4 de l'historique des conversations, puis le TTL du carnet.
      expect(createIndex).toHaveBeenCalledTimes(10);
      expect(await handlers.scoreEdit({}, undefined)).toEqual({ status: 400, body: { error: 'invalid_body' } });
      expect(await handlers.quota(undefined)).toEqual({ status: 401, body: { error: 'unauthenticated' } });
      expect(await handlers.applied({}, undefined)).toEqual({ status: 400, body: { error: 'invalid_body' } });
      expect(await handlers.undone({}, undefined)).toEqual({ status: 400, body: { error: 'invalid_body' } });
      expect(await handlers.scoreAnalyze({}, undefined)).toEqual({ status: 400, body: { error: 'invalid_body' } });
      expect(await handlers.route({}, undefined)).toEqual({ status: 400, body: { error: 'invalid_body' } });
      expect(await handlers.feedback({}, undefined)).toEqual({ status: 400, body: { error: 'invalid_body' } });
      expect(await handlers.conversations(undefined, undefined)).toEqual({ status: 400, body: { error: 'invalid_body' } });
      expect(await handlers.conversation('c1', undefined)).toEqual({ status: 400, body: { error: 'invalid_body' } });
      expect(await handlers.appendMessages('c1', {}, undefined)).toEqual({ status: 400, body: { error: 'invalid_body' } });
      expect(await handlers.removeConversation('c1', undefined)).toEqual({ status: 400, body: { error: 'invalid_body' } });
      // Sans ASSISTANT_ERASE_SECRET, la purge est fermée.
      expect(await handlers.erase({ userId: 'u1' }, 'x'.repeat(64))).toEqual({ status: 503, body: { error: 'erase_unconfigured' } });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('createArchive pose l’index de l’archive ; ArchiveLifecycle archive au démarrage et, à l’arrêt, attend le passage en cours avant la fermeture', async () => {
    const { client, createIndex } = fakeClient();
    const archive = await createArchive(CONFIG_VALUE, client);
    expect(archive).toBeInstanceOf(JournalArchive);
    expect(createIndex).toHaveBeenCalledWith({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    vi.useFakeTimers();
    try {
      const run = vi.spyOn(archive, 'run').mockResolvedValue([]);
      const lifecycle = new ArchiveLifecycle(archive);
      lifecycle.onApplicationBootstrap();
      expect(run).toHaveBeenCalledTimes(1);
      let finish!: (days: string[]) => void;
      run.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
      await vi.advanceTimersByTimeAsync(6 * 3600 * 1000);
      expect(run).toHaveBeenCalledTimes(2);
      let destroyed = false;
      const destroying = lifecycle.onModuleDestroy().then(() => (destroyed = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(destroyed).toBe(false);
      finish([]);
      await destroying;
      await vi.advanceTimersByTimeAsync(24 * 3600 * 1000);
      expect(run).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('createFailureLog journalise le motif, erreur ou valeur', () => {
    const logger = new Logger('test');
    const error = vi.spyOn(logger, 'error').mockImplementation(() => {});
    createFailureLog(logger)('place non rendue', new Error('mongo'));
    createFailureLog(logger)('place non rendue', 'panne');
    expect(error.mock.calls).toEqual([['place non rendue : mongo'], ['place non rendue : panne']]);
  });

  it('createAlert préfixe hors production et journalise un envoi raté sans lever', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('ok'));
    vi.stubGlobal('fetch', fetchMock);
    const logger = new Logger('test');
    const error = vi.spyOn(logger, 'error').mockImplementation(() => {});
    try {
      await createAlert(CONFIG_VALUE, logger)('80 %');
      await createAlert({ ...CONFIG_VALUE, envTag: 'PROD' }, logger)('80 %');
      const texts = fetchMock.mock.calls.map(([, init]) => JSON.parse(init?.body as string).text);
      expect(texts).toEqual(['[PREPROD] 80 %', '80 %']);
      expect(fetchMock.mock.calls[0][0]).toBe('https://hooks.slack.test/error');
      expect(error).not.toHaveBeenCalled();
      fetchMock.mockResolvedValueOnce(new Response('invalid_payload', { status: 400 }));
      await createAlert(CONFIG_VALUE, logger)('80 %');
      expect(error).toHaveBeenCalledWith(expect.stringContaining('rejected HTTP 400'));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('createFeedPost poste le message tel quel et journalise un envoi raté sans lever', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('ok'));
    vi.stubGlobal('fetch', fetchMock);
    const logger = new Logger('test');
    const error = vi.spyOn(logger, 'error').mockImplementation(() => {});
    try {
      await createFeedPost('https://hooks.slack.test/fil', logger)({ text: 'tour' });
      expect(fetchMock.mock.calls[0][0]).toBe('https://hooks.slack.test/fil');
      expect(JSON.parse(fetchMock.mock.calls[0][1]?.body as string)).toEqual({ text: 'tour' });
      expect(error).not.toHaveBeenCalled();
      fetchMock.mockResolvedValueOnce(new Response('no_service', { status: 404 }));
      await createFeedPost('https://hooks.slack.test/fil', logger)({ text: 'tour' });
      expect(error).toHaveBeenCalledWith(expect.stringContaining('fil Chopy non posté : not_sent HTTP 404'));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('feedJournal : sans webhook, le journal seul ; avec, chaque annulation part aussi sur Slack', async () => {
    const mark = vi.fn<AssistantJournal['mark']>(async () => {});
    const journal = { record: vi.fn<AssistantJournal['record']>(), recordBlocked: vi.fn<AssistantJournal['recordBlocked']>(), mark } as unknown as AssistantJournal;
    expect(feedJournal(CONFIG_VALUE, journal)).toBe(journal);
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('ok'));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const fed = feedJournal({ ...CONFIG_VALUE, feedWebhook: 'https://hooks.slack.test/fil' }, journal);
      expect(fed).not.toBe(journal);
      await fed.mark('u1', 'r1', 'undoneAt', new Date());
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      expect(mark).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('createModel : clé principale refusée pour facturation, la demande repart sur la clé de secours ; refusée aussi, Slack le dit', async () => {
    const credits = { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } };
    const fetchMock = vi.fn<typeof fetch>(async (url) =>
      url === CONFIG_VALUE.alertWebhook ? new Response('ok') : new Response(JSON.stringify(credits), { status: 400 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    try {
      const model = createModel({ ...CONFIG_VALUE, anthropicFallbackKey: 'sk-second' }, new Logger('test'));
      await expect(model.complete({ instructions: 'i', catalog: 'c', tools: [], turn: 't' })).rejects.toMatchObject({ outOfCredits: true });
      const keys = fetchMock.mock.calls.map(([, init]) => (init?.headers as Record<string, string> | undefined)?.['x-api-key']).filter(Boolean);
      expect(keys).toEqual(['sk-test', 'sk-second']);
      const slack = fetchMock.mock.calls.filter(([url]) => url === CONFIG_VALUE.alertWebhook).map(([, init]) => JSON.parse(init?.body as string).text);
      // Le refus de facturation n'est pas toujours un manque de crédits (paiement, limite de dépense) : l'alerte ne tranche pas.
      expect(slack).toEqual([expect.stringContaining('bascule sur la clé de secours'), expect.stringContaining('clé de secours est elle aussi refusée')]);
      expect(slack.join(' ')).not.toMatch(/crédits épuisés/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('createModel sans clé de secours : une seule clé, aucune bascule', async () => {
    const credits = { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } };
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(credits), { status: 400 }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      await expect(createModel(CONFIG_VALUE, new Logger('test')).complete({ instructions: 'i', catalog: 'c', tools: [], turn: 't' })).rejects.toMatchObject({ outOfCredits: true });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('createVolumeWatch : sans webhook du fil, aucune surveillance ; avec, le message part sur #chopy-messages, préfixé hors production', async () => {
    const insertOne = vi.fn<() => Promise<void>>(async () => {});
    const collection = { findOne: async () => null, countDocuments: async () => 7_700, insertOne, deleteOne: async () => {} };
    const db = vi.fn<(name: string) => Db>(() => ({ collection: () => collection }) as unknown as Db);
    const client = { db } as unknown as MongoClient;
    expect(createVolumeWatch(CONFIG_VALUE, client)).toBeUndefined();
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('ok'));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const feed = { feedWebhook: 'https://hooks.slack.test/fil' };
      expect(await createVolumeWatch({ ...CONFIG_VALUE, ...feed }, client)?.run(new Date())).toEqual({ turns: 7_700, outcome: { kind: 'sent' }, marker: 'volume-alert-7700' });
      await createVolumeWatch({ ...CONFIG_VALUE, ...feed, envTag: 'PROD' }, client)?.run(new Date());
      expect(db.mock.calls.map(([name]) => name)).toEqual(['db_assistant', 'db_assistant']);
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([feed.feedWebhook, feed.feedWebhook]);
      const texts = fetchMock.mock.calls.map(([, init]) => JSON.parse(init?.body as string).text as string);
      expect(texts[0]).toMatch(/^\[PREPROD\] 📈 Chopy : 7700 tours/);
      expect(texts[1]).toMatch(/^📈 Chopy : 7700 tours/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('VolumeLifecycle : surveille au démarrage seulement avec le webhook du fil et, à l’arrêt, attend le passage en cours', async () => {
    let release!: () => void;
    const findOne = vi.fn<() => Promise<null>>(() => new Promise((resolve) => (release = () => resolve(null))));
    const collection = { findOne, countDocuments: async () => 0 };
    const client = { db: () => ({ collection: () => collection }) } as unknown as MongoClient;
    const idle = new VolumeLifecycle(CONFIG_VALUE, client);
    idle.onApplicationBootstrap();
    await idle.onModuleDestroy();
    expect(findOne).not.toHaveBeenCalled();
    const lifecycle = new VolumeLifecycle({ ...CONFIG_VALUE, feedWebhook: 'https://hooks.slack.test/fil' }, client);
    lifecycle.onApplicationBootstrap();
    expect(findOne).toHaveBeenCalledTimes(1);
    let destroyed = false;
    const destroying = lifecycle.onModuleDestroy().then(() => (destroyed = true));
    await new Promise((resolve) => setImmediate(resolve));
    expect(destroyed).toBe(false);
    release();
    await destroying;
  });

  it("MongoLifecycle ferme le client à l'arrêt", async () => {
    const { client, close } = fakeClient();
    await new MongoLifecycle(client).onApplicationShutdown();
    expect(close).toHaveBeenCalledOnce();
  });
});
