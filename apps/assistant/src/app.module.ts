import { Inject, Injectable, Logger, Module, type OnApplicationShutdown } from '@nestjs/common';
import { MongoClient } from 'mongodb';
import { anthropicClient } from './anthropic';
import { AssistantController, ASSISTANT, type AssistantHandlers } from './assistant.controller';
import { readConfig, type AssistantConfig } from './config';
import { identityClient } from './identity';
import { applied, readQuota, scoreEdit } from './service';
import { postToSlack } from './slack/slack-webhook';
import { AssistantStore } from './store';

export const CONFIG = Symbol('CONFIG');

@Injectable()
export class MongoLifecycle implements OnApplicationShutdown {
  constructor(@Inject(MongoClient) private readonly client: MongoClient) {}

  async onApplicationShutdown(): Promise<void> {
    await this.client.close();
  }
}

export async function connectMongo(config: AssistantConfig): Promise<MongoClient> {
  const client = new MongoClient(config.mongoUri, { appName: 'ltm-assistant' });
  await client.connect();
  return client;
}

/** Alerte sur le canal des erreurs, préfixée hors production ; un envoi raté se journalise sans lever. */
export function createAlert(config: AssistantConfig, logger: Logger) {
  const prefix = config.envTag === 'PROD' ? '' : `[${config.envTag}] `;
  return async (text: string): Promise<void> => {
    const outcome = await postToSlack(config.alertWebhook, `${prefix}${text}`);
    if (outcome.kind !== 'sent') logger.error(`alerte Slack non postée : ${outcome.kind} ${outcome.detail}`);
  };
}

/** Une écriture de compteur en échec : le journal seul, sans alerte, une panne Mongo en produirait une par tour. */
export function createFailureLog(logger: Logger) {
  return (what: string, error: unknown): void => logger.error(`${what} : ${error instanceof Error ? error.message : String(error)}`);
}

export async function createAssistant(config: AssistantConfig, client: MongoClient): Promise<AssistantHandlers> {
  const store = new AssistantStore(client.db(config.db));
  await store.ensureIndexes();
  const deps = {
    identify: identityClient(config.hubApiUrl),
    store,
    model: anthropicClient({ key: config.anthropicKey, model: config.model }),
    modelName: config.model,
    monthlyBudgetUsd: config.monthlyBudgetUsd,
    alert: createAlert(config, new Logger('budget')),
    logFailure: createFailureLog(new Logger('quota')),
    now: () => new Date(),
    clock: () => performance.now(),
  };
  return { scoreEdit: (raw, cookie) => scoreEdit(deps, raw, cookie), quota: (cookie) => readQuota(deps, cookie), applied: (raw, cookie) => applied(deps, raw, cookie) };
}

@Module({
  controllers: [AssistantController],
  providers: [
    { provide: CONFIG, useFactory: () => readConfig(process.env) },
    { provide: MongoClient, useFactory: connectMongo, inject: [CONFIG] },
    MongoLifecycle,
    { provide: ASSISTANT, useFactory: createAssistant, inject: [CONFIG, MongoClient] },
  ],
})
export class AppModule {}
