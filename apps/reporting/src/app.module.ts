import { setTimeout as sleep } from 'node:timers/promises';
import { Inject, Injectable, Logger, Module, type OnApplicationShutdown } from '@nestjs/common';
import { MongoClient } from 'mongodb';
import { envPrefix, readConfig, type ReportingConfig } from './config';
import { MongoFeedStore } from './feed/feed-store';
import { FeedService } from './feed/feed.service';
import { Alerter } from './slack/alerter';
import { postToSlack } from './slack/slack-webhook';

export const CONFIG = Symbol('CONFIG');

@Injectable()
export class MongoLifecycle implements OnApplicationShutdown {
  constructor(@Inject(MongoClient) private readonly client: MongoClient) {}

  async onApplicationShutdown(): Promise<void> {
    await this.client.close();
  }
}

export async function connectMongo(config: ReportingConfig): Promise<MongoClient> {
  const client = new MongoClient(config.mongoUri, { appName: 'ltm-reporting' });
  await client.connect();
  return client;
}

export async function createFeedService(config: ReportingConfig, client: MongoClient): Promise<FeedService> {
  const store = new MongoFeedStore(client.db(config.factsDb), client.db(config.reportingDb));
  await store.ensureIndexes();
  const prefix = envPrefix(config.envTag);
  const logger = new Logger('feed');
  const alerts = new Alerter((text) => postToSlack(config.alertWebhook, text), prefix, logger);
  return new FeedService(
    {
      store,
      post: (text) => postToSlack(config.feedWebhook, text),
      alerts,
      prefix,
      now: () => new Date(),
      sleep: (ms) => sleep(ms),
    },
    logger,
  );
}

@Module({
  providers: [
    { provide: CONFIG, useFactory: () => readConfig(process.env) },
    { provide: MongoClient, useFactory: connectMongo, inject: [CONFIG] },
    MongoLifecycle,
    { provide: FeedService, useFactory: createFeedService, inject: [CONFIG, MongoClient] },
  ],
})
export class AppModule {}
