import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { MongoClient, type Db } from 'mongodb';
import { describe, expect, it, vi } from 'vitest';
import { AppModule, CONFIG, connectMongo, createFeedService, MongoLifecycle } from './app.module';
import type { ReportingConfig } from './config';
import { FeedService } from './feed/feed.service';

const CONFIG_VALUE: ReportingConfig = {
  mongoUri: 'mongodb://127.0.0.1:1/?serverSelectionTimeoutMS=100',
  factsDb: 'db_user',
  reportingDb: 'db_reporting',
  feedWebhook: 'https://hooks.slack.test/feed',
  alertWebhook: 'https://hooks.slack.test/error',
  envTag: 'PREPROD',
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

  it('createFeedService lit les deux bases et pose les index du fil', async () => {
    const { client, db, createIndex } = fakeClient();
    expect(await createFeedService(CONFIG_VALUE, client)).toBeInstanceOf(FeedService);
    expect(db.mock.calls.map(([name]) => name)).toEqual(['db_user', 'db_reporting']);
    expect(createIndex).toHaveBeenCalledTimes(2);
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
    await moduleRef.close();
    expect(order).toEqual(['feed', 'mongo']);
  });
});
