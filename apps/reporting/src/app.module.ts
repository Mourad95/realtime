import { setTimeout as sleep } from 'node:timers/promises';
import { Inject, Injectable, Logger, Module, type OnApplicationShutdown } from '@nestjs/common';
import { MongoClient } from 'mongodb';
import Stripe from 'stripe';
import { envPrefix, readConfig, type ReportConfig, type ReportingConfig } from './config';
import { MongoFeedStore } from './feed/feed-store';
import { FeedService } from './feed/feed.service';
import { heartbeatPath, touchHeartbeat } from './heartbeat';
import { MongoReportStore } from './report/report-store';
import type { ReportDeps } from './report/report-run';
import { ReportDisabled, ReportService } from './report/report.service';
import { Alerter } from './slack/alerter';
import { postToSlack } from './slack/slack-webhook';
import { fetchEcbRates } from './stores/ecb-rates';

export const CONFIG = Symbol('CONFIG');
export const REPORT = Symbol('REPORT');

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

const createAlerter = (config: ReportingConfig, logger: Logger) =>
  new Alerter((text) => postToSlack(config.alertWebhook, text), envPrefix(config.envTag), logger);

export async function createFeedService(config: ReportingConfig, client: MongoClient): Promise<FeedService> {
  const store = new MongoFeedStore(client.db(config.factsDb), client.db(config.reportingDb));
  await store.ensureIndexes();
  const logger = new Logger('feed');
  return new FeedService(
    {
      store,
      post: (text) => postToSlack(config.appNewsWebhook, text),
      alerts: createAlerter(config, logger),
      prefix: envPrefix(config.envTag),
      envTag: config.envTag,
      storeEvents: config.feedStoreEvents,
      now: () => new Date(),
      sleep: (ms) => sleep(ms),
    },
    logger,
    () => touchHeartbeat(heartbeatPath(process.env), logger),
  );
}

const stripeClient = (key: string) => new Stripe(key, { maxNetworkRetries: 2, timeout: 20_000 });

/** Partagé par le service et la CLI de rejeu. */
export function createReportDeps(config: ReportingConfig, report: ReportConfig, client: MongoClient, logger: Logger): ReportDeps {
  return {
    sources: {
      factsDb: client.db(config.factsDb),
      stripe: { hub: stripeClient(report.stripeKeys.hub), legacy: stripeClient(report.stripeKeys.legacy) },
      fetchRates: () => fetchEcbRates(),
    },
    store: new MongoReportStore(client.db(config.reportingDb)),
    post: report.slack ? (message) => postToSlack(config.appNewsWebhook, message) : null,
    alerts: createAlerter(config, logger),
    prefix: envPrefix(config.envTag),
  };
}

export function createReportService(config: ReportingConfig, client: MongoClient): ReportService | ReportDisabled {
  const logger = new Logger('report');
  if (!config.report) return new ReportDisabled(logger);
  return new ReportService({ ...createReportDeps(config, config.report, client, logger), now: () => new Date() }, logger);
}

@Module({
  providers: [
    { provide: CONFIG, useFactory: () => readConfig(process.env) },
    { provide: MongoClient, useFactory: connectMongo, inject: [CONFIG] },
    MongoLifecycle,
    { provide: FeedService, useFactory: createFeedService, inject: [CONFIG, MongoClient] },
    { provide: REPORT, useFactory: createReportService, inject: [CONFIG, MongoClient] },
  ],
})
export class AppModule {}
