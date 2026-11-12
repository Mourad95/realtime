import 'reflect-metadata';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { MongoClient, type Db } from 'mongodb';
import { describe, expect, it, vi } from 'vitest';
import {
  AppModule,
  CONFIG,
  connectMongo,
  createFeedService,
  createReportDeps,
  createReportService,
  MongoLifecycle,
  REPORT,
} from './app.module';
import type { ReportingConfig } from './config';
import { FeedService } from './feed/feed.service';
import { ReportDisabled, ReportService } from './report/report.service';

const CONFIG_VALUE: ReportingConfig = {
  mongoUri: 'mongodb://127.0.0.1:1/?serverSelectionTimeoutMS=100',
  factsDb: 'db_user',
  reportingDb: 'db_reporting',
  appNewsWebhook: 'https://hooks.slack.test/app-news',
  alertWebhook: 'https://hooks.slack.test/error',
  envTag: 'PREPROD',
  feedStoreEvents: false,
  report: null,
};

const REPORT_CONFIG = { stripeKeys: { hub: 'rk_test_hub', legacy: 'rk_test_legacy' }, slack: true };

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

  it('createFeedService lit les deux bases et pose les index du fil', async () => {
    const { client, db, createIndex } = fakeClient();
    expect(await createFeedService(CONFIG_VALUE, client)).toBeInstanceOf(FeedService);
    expect(db.mock.calls.map(([name]) => name)).toEqual(['db_user', 'db_reporting']);
    expect(createIndex).toHaveBeenCalledTimes(2);
  });

  it('createFeedService relie le fil au fichier de battement de HEARTBEAT_FILE', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'app-heartbeat-'));
    const file = join(dir, 'beat');
    vi.stubEnv('HEARTBEAT_FILE', file);
    try {
      const service = await createFeedService(CONFIG_VALUE, fakeClient().client);
      await (service as unknown as { beat: () => Promise<void> }).beat();
      expect((await stat(file)).isFile()).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('createReportService : désactivé sans ses variables, sinon lit les deux bases', () => {
    const { client, db } = fakeClient();
    expect(createReportService(CONFIG_VALUE, client)).toBeInstanceOf(ReportDisabled);
    expect(db).not.toHaveBeenCalled();
    expect(createReportService({ ...CONFIG_VALUE, report: REPORT_CONFIG }, client)).toBeInstanceOf(ReportService);
    expect(db.mock.calls.map(([name]) => name)).toEqual(['db_user', 'db_reporting']);
  });

  it('createReportDeps : rapport sur le webhook #ltm-app-news, alertes sur le leur, taux BCE lus', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('ok'));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const { client } = fakeClient();
      const deps = createReportDeps(CONFIG_VALUE, REPORT_CONFIG, client, new Logger('test'));
      expect(await deps.post?.({ text: 'rapport' })).toEqual({ kind: 'sent' });
      await deps.alerts.raise('k', 'alerte');
      await expect(deps.sources.fetchRates()).rejects.toThrow('aucun taux');
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        'https://hooks.slack.test/app-news',
        'https://hooks.slack.test/error',
        expect.stringContaining('ecb.europa.eu'),
      ]);
      expect(deps.prefix).toBe('[PREPROD] ');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('createReportDeps : REPORT_SLACK=false ne branche aucun envoi', () => {
    const { client } = fakeClient();
    expect(createReportDeps(CONFIG_VALUE, { ...REPORT_CONFIG, slack: false }, client, new Logger('test')).post).toBeNull();
  });

  it('le module ferme la connexion Mongo après l’arrêt du fil', async () => {
    const { client, close } = fakeClient();
    const order: string[] = [];
    close.mockImplementation(async () => {
      order.push('mongo');
    });
    const feed = { onApplicationBootstrap: async () => {}, onModuleDestroy: async () => void order.push('feed') };
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(CONFIG)
      .useValue(CONFIG_VALUE)
      .overrideProvider(MongoClient)
      .useValue(client)
      .overrideProvider(FeedService)
      .useValue(feed)
      .compile();
    await moduleRef.init();
    expect(moduleRef.get(MongoLifecycle)).toBeInstanceOf(MongoLifecycle);
    expect(moduleRef.get(REPORT)).toBeInstanceOf(ReportDisabled);
    await moduleRef.close();
    expect(order).toEqual(['feed', 'mongo']);
  });
});
