import { Inject, Injectable, Logger, Module, type OnApplicationBootstrap, type OnApplicationShutdown, type OnModuleDestroy } from '@nestjs/common';
import { MongoClient } from 'mongodb';
import { scoreAnalyze } from './analysis/analyze';
import { anthropicClient, type ModelClient } from './anthropic';
import { JournalArchive, scheduleArchive } from './archive';
import { AssistantController, ASSISTANT, type AssistantHandlers } from './assistant.controller';
import { readConfig, type AssistantConfig } from './config';
import { appendMessages, type ConversationDeps, listConversations, readConversation, removeConversation } from './conversation-routes';
import { AssistantConversations } from './conversations';
import { eraseAccount } from './erase';
import { messageOf } from './errors';
import { withFallbackKey } from './fallback';
import { type FeedJournal, withFeed } from './feed';
import { feedback } from './feedback';
import { identityClient } from './identity';
import { AssistantJournal } from './journal';
import { AssistantNotes } from './notes';
import { scoreRoute } from './route/route';
import { applied, readQuota, scoreEdit, undone } from './service';
import { postToSlack, type SlackMessage } from './slack/slack-webhook';
import { AssistantStore } from './store';
import { scheduleVolumeWatch, VolumeWatch } from './volume-watch';

export const CONFIG = Symbol('CONFIG');

@Injectable()
export class MongoLifecycle implements OnApplicationShutdown {
  constructor(@Inject(MongoClient) private readonly client: MongoClient) {}

  async onApplicationShutdown(): Promise<void> {
    await this.client.close();
  }
}

/**
 * L'archive du journal : ses index au démarrage, un passage tout de suite puis toutes les six heures. À l'arrêt, le
 * passage en cours se termine avant la fermeture du client : Nest appelle tous les `onModuleDestroy` avant les
 * `onApplicationShutdown` (documentation NestJS, « Lifecycle events »).
 */
@Injectable()
export class ArchiveLifecycle implements OnApplicationBootstrap, OnModuleDestroy {
  private stop?: () => Promise<void>;

  constructor(@Inject(JournalArchive) private readonly archive: JournalArchive) {}

  onApplicationBootstrap(): void {
    this.stop = scheduleArchive(this.archive, new Logger('archive'));
  }

  async onModuleDestroy(): Promise<void> {
    await this.stop?.();
  }
}

/**
 * La surveillance du volume (`src/volume-watch.ts`), seulement quand le webhook de #chopy-messages est posé : un
 * passage au démarrage puis toutes les six heures. À l'arrêt, comme l'archive, le passage en cours se termine avant
 * la fermeture du client.
 */
@Injectable()
export class VolumeLifecycle implements OnApplicationBootstrap, OnModuleDestroy {
  private stop?: () => Promise<void>;

  constructor(
    @Inject(CONFIG) private readonly config: AssistantConfig,
    @Inject(MongoClient) private readonly client: MongoClient,
  ) {}

  onApplicationBootstrap(): void {
    const watch = createVolumeWatch(this.config, this.client);
    if (watch) this.stop = scheduleVolumeWatch(watch, new Logger('volume'));
  }

  async onModuleDestroy(): Promise<void> {
    await this.stop?.();
  }
}

/** Le message part sur #chopy-messages, préfixé hors production comme les alertes. */
export function createVolumeWatch(config: AssistantConfig, client: MongoClient): VolumeWatch | undefined {
  const webhook = config.feedWebhook;
  if (!webhook) return undefined;
  const prefix = config.envTag === 'PROD' ? '' : `[${config.envTag}] `;
  return new VolumeWatch(client.db(config.db), (text) => postToSlack(webhook, `${prefix}${text}`));
}

export async function createArchive(config: AssistantConfig, client: MongoClient): Promise<JournalArchive> {
  const archive = new JournalArchive(client.db(config.db));
  await archive.ensureIndexes();
  return archive;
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

/** L'envoi d'un tour au fil #chopy-messages ; un envoi raté se journalise sans lever, il ne se rejoue pas. */
export function createFeedPost(webhook: string, logger: Logger) {
  return async (message: SlackMessage): Promise<void> => {
    const outcome = await postToSlack(webhook, message);
    if (outcome.kind !== 'sent') logger.error(`fil Chopy non posté : ${outcome.kind} ${outcome.detail}`);
  };
}

/** Le journal, doublé du fil Slack quand son webhook est posé. */
export function feedJournal(config: AssistantConfig, journal: AssistantJournal): FeedJournal {
  if (!config.feedWebhook) return journal;
  const logger = new Logger('fil');
  return withFeed(journal, createFeedPost(config.feedWebhook, logger), config.envTag, createFailureLog(logger));
}

/** Une écriture de compteur ou de journal en échec : le log seul, sans alerte, une panne Mongo en produirait une par tour. */
export function createFailureLog(logger: Logger) {
  return (what: string, error: unknown): void => logger.error(`${what} : ${messageOf(error)}`);
}

/**
 * Le client du modèle. Avec une clé de secours (seconde organisation Console), un refus de facturation de la clé
 * principale fait basculer la demande sur elle. L'équipe est prévenue sur Slack à chaque bascule, et quand la clé de
 * secours est refusée à son tour.
 */
export function createModel(config: AssistantConfig, logger: Logger): ModelClient {
  const primary = anthropicClient({ key: config.anthropicKey, model: config.model });
  if (!config.anthropicFallbackKey) return primary;
  const alert = createAlert(config, logger);
  return withFallbackKey(primary, anthropicClient({ key: config.anthropicFallbackKey, model: config.model }), {
    onSwitch: () => void alert('Chopy : clé Anthropic principale refusée pour facturation (crédits, paiement ou limite de dépense), bascule sur la clé de secours.'),
    onExhausted: () => void alert("Chopy : la clé de secours est elle aussi refusée pour facturation, l'assistant ne répond plus. Recharger l'une des deux organisations Console."),
  });
}

/** Les routes de l'historique des conversations (spec 2026-11-11-chopy-historique-conversations §4.2). */
export function conversationHandlers(deps: ConversationDeps): Pick<AssistantHandlers, 'conversations' | 'conversation' | 'appendMessages' | 'removeConversation'> {
  return {
    conversations: (scoreId, cookie) => listConversations(deps, scoreId, cookie),
    conversation: (id, cookie) => readConversation(deps, id, cookie),
    appendMessages: (id, raw, cookie) => appendMessages(deps, id, raw, cookie),
    removeConversation: (id, cookie) => removeConversation(deps, id, cookie),
  };
}

export async function createAssistant(config: AssistantConfig, client: MongoClient): Promise<AssistantHandlers> {
  const db = client.db(config.db);
  const store = new AssistantStore(db);
  const journal = new AssistantJournal(db);
  const conversations = new AssistantConversations(db);
  const notes = new AssistantNotes(db);
  await store.ensureIndexes();
  await journal.ensureIndexes();
  await conversations.ensureIndexes();
  await notes.ensureIndexes();
  const deps = {
    identify: identityClient(config.hubApiUrl),
    store,
    journal: feedJournal(config, journal),
    notes,
    model: createModel(config, new Logger('model')),
    modelName: config.model,
    monthlyBudgetUsd: config.monthlyBudgetUsd,
    alert: createAlert(config, new Logger('budget')),
    logFailure: createFailureLog(new Logger('quota')),
    now: () => new Date(),
    clock: () => performance.now(),
    guideThinking: config.guideThinking,
  };
  return {
    scoreEdit: (raw, cookie) => scoreEdit(deps, raw, cookie),
    quota: (cookie) => readQuota(deps, cookie),
    applied: (raw, cookie) => applied(deps, raw, cookie),
    undone: (raw, cookie) => undone({ ...deps, conversations }, raw, cookie),
    scoreAnalyze: (raw, cookie) => scoreAnalyze(deps, raw, cookie),
    route: (raw, cookie) => scoreRoute(deps, raw, cookie),
    feedback: (raw, cookie) => feedback({ identify: deps.identify, journal, logFailure: deps.logFailure, now: deps.now }, raw, cookie),
    ...conversationHandlers({ identify: deps.identify, conversations, journal, store, logFailure: deps.logFailure, now: deps.now }),
    erase: (raw, secret) => eraseAccount({ secret: config.eraseSecret, conversations, journal, store, notes, logFailure: createFailureLog(new Logger('purge')) }, raw, secret),
  };
}

@Module({
  controllers: [AssistantController],
  providers: [
    { provide: CONFIG, useFactory: () => readConfig(process.env) },
    { provide: MongoClient, useFactory: connectMongo, inject: [CONFIG] },
    MongoLifecycle,
    { provide: JournalArchive, useFactory: createArchive, inject: [CONFIG, MongoClient] },
    ArchiveLifecycle,
    VolumeLifecycle,
    { provide: ASSISTANT, useFactory: createAssistant, inject: [CONFIG, MongoClient] },
  ],
})
export class AppModule {}
