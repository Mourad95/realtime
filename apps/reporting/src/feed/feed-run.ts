/**
 * Un passage du fil : lire les faits nouveaux du journal, poster chacun au
 * plus une fois dans #ltm-app-news.
 *
 * Les faits de compte ne sont lus que de `relay: queue` : les documents
 * historiques en `relay: script` ont été annoncés par l'Apps Script v57, que
 * hub/api n'appelle pas en `queue` ; les relire les doublerait. Les
 * `store.event` (`relay: journal`) ne sont lus que si `storeEvents` est posé, et
 * seulement ceux écrits après la première lecture : les précédents ont été
 * annoncés par `notifyAppNews` de hub/api, muet en `queue` (wiki
 * `03-bounded-contexts/notifications/README.md`, « Fil #ltm-app-news »).
 * Les `giftcard.sold` (`relay: journal`) se lisent tous : aucun n'existait avant
 * le fil, le Zap Gift Up → Slack les annonçait sans passer par le journal.
 */
import type { PostOutcome, SlackMessage } from '../slack/slack-webhook';
import { parseFeedFact, SUPERSEDED_REASON, type FeedFact } from './feed-fact';
import type { FeedCursor, FeedStore, PostEntry, RawFact } from './feed-store';
import { isInternalUser, subjectDecision } from './feed-subject';
import { feedText } from './feed-text';
import { giftCardSoldText, GIFT_CARD_SOLD_TYPE, parseGiftCardSold, type GiftCardSoldFact } from './giftcard-sold';
import { parseStoreEvent, STORE_EVENT_TYPE, type StoreEventFact } from './store-event-fact';
import { storeEventMessage } from './store-event-message';

/**
 * Relecture en arrière du point de reprise : un fait journalisé par une autre
 * instance de hub/api peut devenir visible après un fait plus récent (horloges,
 * écritures concurrentes). Les faits déjà réglés sont écartés par `feed_posts`.
 */
export const FEED_OVERLAP_MS = 2 * 60_000;
export const FEED_BATCH = 500;
/** Même seuil que le worker (`hub/mailing`, `src/mailing/account-events.ts` § `ANNOUNCE_MAX_AGE_MS`) : un fait rejoué tard n'est plus une nouvelle. */
export const FEED_MAX_AGE_MS = 24 * 3600_000;
/** Slack : un message par seconde et par canal (docs.slack.dev, « Rate limits », lu le 2026-10-19). */
export const POST_INTERVAL_MS = 1_000;
export const HALT_DELAY_MS = 60_000;

export interface FeedAlerts {
  raise(key: string, title: string, lines?: readonly string[]): Promise<void>;
  clear(key: string): void;
}

export interface FeedDeps {
  store: FeedStore;
  post: (message: string | SlackMessage) => Promise<PostOutcome>;
  alerts: FeedAlerts;
  /** `[PREPROD] ` hors prod, vide en prod. */
  prefix: string;
  /** L'environnement du processus : il étiquette une notification store (`envTagOf`) et décide de l'écho Google. */
  envTag: 'PROD' | 'PREPROD';
  /** Annoncer aussi les `store.event`. */
  storeEvents: boolean;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  /** Appelé après chaque fait traité (posté ou écarté, pas déjà réglé) : un passage long reste vivant pour le HEALTHCHECK. */
  progress?: () => Promise<void>;
}

export type TickResult = { kind: 'done' } | { kind: 'halted'; retryInMs: number };

type FactResult = { kind: 'skipped' } | { kind: 'posted' } | { kind: 'halted'; retryInMs: number };
type Decision = { kind: 'skip'; reason: string } | { kind: 'post'; message: string | SlackMessage };

export async function decide(fact: FeedFact, deps: Pick<FeedDeps, 'store' | 'prefix' | 'now'>): Promise<Decision> {
  if (fact.type === 'subscription.ended' && fact.payload.reason === SUPERSEDED_REASON) {
    return { kind: 'skip', reason: 'superseded' };
  }
  if (deps.now().getTime() - fact.occurredAt.getTime() > FEED_MAX_AGE_MS) return { kind: 'skip', reason: 'stale' };
  const subject = subjectDecision(await deps.store.findUser(fact.payload.userId));
  if (subject.kind === 'skip') return subject;
  return { kind: 'post', message: deps.prefix + feedText(fact, subject.email) };
}

/**
 * Le topic RTDN Google alimente les deux environnements : un achat réel qui ne
 * trouve aucun compte en préprod est celui que la prod annonce déjà.
 */
const isProdEcho = ({ payload }: StoreEventFact, envTag: FeedDeps['envTag']) =>
  envTag === 'PREPROD' && payload.store === 'google' && payload.orphan === true && !payload.sandbox;

/**
 * Une notification store se poste sans garde du sujet : `notifyAppNews` de
 * hub/api les annonçait toutes, y compris celles d'un compte sans adresse (« — »).
 * Seule exception, le compte interne (`isInternal`) : un achat de test n'est pas une vente.
 */
export async function decideStoreEvent(
  fact: StoreEventFact,
  deps: Pick<FeedDeps, 'store' | 'envTag' | 'now'>,
): Promise<Decision> {
  if (deps.now().getTime() - fact.occurredAt.getTime() > FEED_MAX_AGE_MS) return { kind: 'skip', reason: 'stale' };
  if (isProdEcho(fact, deps.envTag)) return { kind: 'skip', reason: 'prod_echo' };
  const { userId } = fact.payload;
  const user = userId ? await deps.store.findUser(userId) : null;
  if (isInternalUser(user)) return { kind: 'skip', reason: 'internal_account' };
  const email = typeof user?.email === 'string' && user.email.trim() ? user.email.trim() : null;
  return { kind: 'post', message: storeEventMessage(fact, { email, envTag: deps.envTag, now: deps.now() }) };
}

/** Une carte cadeau n'a pas de compte : aucune garde du sujet, seulement l'âge. */
export function decideGiftCardSold(fact: GiftCardSoldFact, deps: Pick<FeedDeps, 'prefix' | 'now'>): Decision {
  if (deps.now().getTime() - fact.occurredAt.getTime() > FEED_MAX_AGE_MS) return { kind: 'skip', reason: 'stale' };
  return { kind: 'post', message: deps.prefix + giftCardSoldText(fact) };
}

async function settleOutcome(entry: PostEntry, outcome: PostOutcome, deps: FeedDeps): Promise<FactResult> {
  switch (outcome.kind) {
    case 'sent':
      await deps.store.settle(entry.id, 'sent');
      deps.alerts.clear('feed:not_sent');
      return { kind: 'posted' };
    case 'rejected':
      await deps.store.settle(entry.id, 'failed', outcome.detail);
      await deps.alerts.raise('feed:rejected', 'Fil : message refusé par Slack, non renvoyé', [entry.id, outcome.detail]);
      return { kind: 'posted' };
    case 'not_sent':
      await deps.store.release(entry.id);
      await deps.alerts.raise('feed:not_sent', 'Fil : Slack ne reçoit pas les messages, reprise automatique', [outcome.detail]);
      return { kind: 'halted', retryInMs: Math.max(HALT_DELAY_MS, outcome.retryAfterMs ?? 0) };
    case 'unknown':
      await deps.store.settle(entry.id, 'uncertain', outcome.detail);
      await deps.alerts.raise(`feed:uncertain:${entry.id}`, 'Fil : message peut-être non posté, non renvoyé', [
        entry.id,
        outcome.detail,
      ]);
      return { kind: 'halted', retryInMs: HALT_DELAY_MS };
  }
}

async function decideRaw(raw: RawFact, deps: FeedDeps): Promise<Decision | null> {
  if (raw.type === STORE_EVENT_TYPE) {
    const event = parseStoreEvent(raw);
    return event && decideStoreEvent(event, deps);
  }
  if (raw.type === GIFT_CARD_SOLD_TYPE) {
    const sale = parseGiftCardSold(raw);
    return sale && decideGiftCardSold(sale, deps);
  }
  const fact = parseFeedFact(raw);
  return fact && decide(fact, deps);
}

export async function handleFact(raw: RawFact, deps: FeedDeps): Promise<FactResult> {
  const entry: PostEntry = { id: raw._id, type: String(raw.type), recordedAt: raw.recordedAt };
  const decision = await decideRaw(raw, deps);
  if (!decision) {
    await deps.store.claim(entry, 'skipped', 'invalid');
    await deps.alerts.raise('feed:invalid', 'Fil : fait hors contrat, non annoncé', [`${entry.id} (${entry.type})`]);
    return { kind: 'skipped' };
  }
  if (decision.kind === 'skip') {
    await deps.store.claim(entry, 'skipped', decision.reason);
    return { kind: 'skipped' };
  }
  if (!(await deps.store.claim(entry, 'processing'))) return { kind: 'skipped' };
  const result = await settleOutcome(entry, await deps.post(decision.message), deps);
  if (result.kind === 'posted') await deps.sleep(POST_INTERVAL_MS);
  return result;
}

type PageResult = { last: Date | null; halt?: number; stopped: boolean };

async function runPage(page: readonly RawFact[], deps: FeedDeps, signal: AbortSignal): Promise<PageResult> {
  const settled = await deps.store.settledIds(page.map((raw) => raw._id));
  let last: Date | null = null;
  for (const raw of page) {
    if (signal.aborted) return { last, stopped: true };
    if (!settled.has(raw._id)) {
      const result = await handleFact(raw, deps);
      if (result.kind === 'halted') return { last, halt: result.retryInMs, stopped: false };
      // Seuls les faits traités touchent Mongo ou Slack : les déjà réglés se relisent sans attente.
      await deps.progress?.();
    }
    last = raw.recordedAt;
  }
  return { last, stopped: false };
}

/** Au premier démarrage, le fil part de maintenant : l'historique n'est pas rejoué. */
async function startingPoint(store: FeedStore, now: Date): Promise<Date> {
  const checkpoint = await store.loadCheckpoint();
  if (checkpoint) return checkpoint;
  await store.saveCheckpoint(now);
  return now;
}

/**
 * Où commencent les `store.event` : à la première lecture. Un `store.event`
 * antérieur a déjà été annoncé par `notifyAppNews` de hub/api ; les lire
 * doublerait le canal.
 */
async function storeEventsStart(deps: FeedDeps): Promise<Date | null> {
  if (!deps.storeEvents) return null;
  const known = await deps.store.loadStoreEventsSince();
  if (known) return known;
  const now = deps.now();
  await deps.store.saveStoreEventsSince(now);
  return now;
}

export async function runFeedTick(deps: FeedDeps, signal: AbortSignal): Promise<TickResult> {
  const checkpoint = await startingPoint(deps.store, deps.now());
  const storeEventsSince = await storeEventsStart(deps);
  let cursor: FeedCursor = { recordedAt: new Date(checkpoint.getTime() - FEED_OVERLAP_MS), id: '' };
  for (;;) {
    const page = await deps.store.readFacts(cursor, FEED_BATCH, storeEventsSince);
    const result = await runPage(page, deps, signal);
    if (result.last) await deps.store.saveCheckpoint(result.last);
    if (result.halt !== undefined) return { kind: 'halted', retryInMs: result.halt };
    const tail = page.at(-1);
    if (result.stopped || page.length < FEED_BATCH || !tail) return { kind: 'done' };
    cursor = { recordedAt: tail.recordedAt, id: tail._id };
  }
}

/**
 * Au démarrage : une réservation sans issue vient d'un arrêt brutal pendant un
 * post. Le message est peut-être parti ; il passe `uncertain`, n'est jamais
 * renvoyé, et l'alerte part une seule fois.
 */
export async function settleInterrupted(store: FeedStore, alerts: FeedAlerts): Promise<void> {
  const ids = await store.processingIds();
  if (ids.length === 0) return;
  for (const id of ids) await store.settle(id, 'uncertain', 'interrupted');
  await alerts.raise('feed:interrupted', `Fil : ${ids.length} message(s) peut-être non posté(s) avant un arrêt, non renvoyé(s)`, ids.slice(0, 20));
}
