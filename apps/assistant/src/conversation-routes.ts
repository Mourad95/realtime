import { z } from 'zod';
import type { AssistantConversations, ConversationSummary, StoredConversation, StoredMessage } from './conversations';
import type { IdentityResult } from './identity';
import type { AssistantJournal } from './journal';
import type { AssistantStore } from './store';

/**
 * Les routes de l'historique des conversations (spec 2026-11-11-chopy-historique-conversations §4.2). Elles lisent
 * l'identité comme les autres routes et ne décomptent aucun tour du forfait ; les écritures (ajout, suppression) ont
 * leur propre plafond par heure (`AssistantStore.writeThrottle`).
 */

export const TEXT_MAX = 2000;

const idSchema = z.uuid();
const scoreIdSchema = z.string().min(1).max(64);

/** Un message affiché : le texte se coupe à `TEXT_MAX` plutôt que de faire refuser l'échange entier. */
const messageSchema = z.object({
  id: z.uuid(),
  role: z.enum(['user', 'chopy']),
  text: z.string().transform((text) => text.slice(0, TEXT_MAX)),
  at: z.iso.datetime().transform((at) => new Date(at)),
  surface: z.enum(['score', 'roll']),
  requestId: z.uuid().optional(),
  bars: z.array(z.int().min(1)).max(200).optional(),
  result: z.enum(['applied', 'undone']).optional(),
});

export const appendSchema = z.object({ scoreId: scoreIdSchema, messages: z.array(messageSchema).min(1).max(4) });

type ErrorName = 'invalid_body' | 'unauthenticated' | 'support_session' | 'assistant_unavailable' | 'not_found' | 'conversation_taken' | 'conversation_deleted';
export type ConversationFailure =
  | { status: 400 | 401 | 403 | 404 | 409 | 410 | 503; body: { error: ErrorName } }
  | { status: 429; body: { error: 'rate_limited'; resetsAt: string } };

export type ListOutcome = { status: 200; body: { conversations: ConversationSummary[] } } | ConversationFailure;
export type ReadOutcome = { status: 200; body: { id: string } & Pick<StoredConversation, 'scoreId' | 'title' | 'messages'> } | ConversationFailure;
export type AppendOutcome = { status: 200; body: { requests: number; updatedAt: Date } } | ConversationFailure;
export type RemoveOutcome = { status: 204; body: undefined } | ConversationFailure;

export interface ConversationDeps {
  identify: (cookie: string | undefined) => Promise<IdentityResult>;
  conversations: Pick<AssistantConversations, 'list' | 'read' | 'append' | 'remove' | 'markUndone'>;
  journal: Pick<AssistantJournal, 'undoneAmong'>;
  store: Pick<AssistantStore, 'writeThrottle'>;
  logFailure: (what: string, error: unknown) => void;
  now: () => Date;
}

const failure = (status: 400 | 401 | 403 | 404 | 409 | 410 | 503, error: ErrorName): ConversationFailure => ({ status, body: { error } });

/** Le compte qui appelle ; les mêmes refus que les autres routes (`pipeline.ts`, `identify`). */
async function owner(deps: ConversationDeps, cookie: string | undefined): Promise<ConversationFailure | string> {
  const who = await deps.identify(cookie);
  if (who.kind === 'anonymous') return failure(401, 'unauthenticated');
  if (who.kind === 'unavailable') return failure(503, 'assistant_unavailable');
  // Une session de support voit le compte d'un autre : elle ne lit ni n'écrit son historique.
  if (who.identity.support) return failure(403, 'support_session');
  return who.identity.userId;
}

/** Le compte qui écrit, dans la limite des écritures de l'heure. */
async function writer(deps: ConversationDeps, cookie: string | undefined): Promise<ConversationFailure | { userId: string; now: Date }> {
  const userId = await owner(deps, cookie);
  if (typeof userId !== 'string') return userId;
  const now = deps.now();
  const resetsAt = await deps.store.writeThrottle(userId, now);
  return resetsAt ? { status: 429, body: { error: 'rate_limited', resetsAt: resetsAt.toISOString() } } : { userId, now };
}

/** `GET api/assistant/conversations?scoreId=` : les conversations de la transcription, la plus récente d'abord. */
export async function listConversations(deps: ConversationDeps, scoreId: unknown, cookie: string | undefined): Promise<ListOutcome> {
  const parsed = scoreIdSchema.safeParse(scoreId);
  if (!parsed.success) return failure(400, 'invalid_body');
  const userId = await owner(deps, cookie);
  if (typeof userId !== 'string') return userId;
  return { status: 200, body: { conversations: await deps.conversations.list(userId, parsed.data) } };
}

/** `GET api/assistant/conversations/:id` : 404 pour une conversation absente, supprimée ou d'un autre compte. */
export async function readConversation(deps: ConversationDeps, id: unknown, cookie: string | undefined): Promise<ReadOutcome> {
  const parsed = idSchema.safeParse(id);
  if (!parsed.success) return failure(400, 'invalid_body');
  const userId = await owner(deps, cookie);
  if (typeof userId !== 'string') return userId;
  const found = await deps.conversations.read(userId, parsed.data);
  if (!found) return failure(404, 'not_found');
  const { _id, scoreId, title, messages } = found;
  return { status: 200, body: { id: _id, scoreId, title, messages } };
}

/**
 * Le signal d'annulation (`POST api/assistant/undone`) peut devancer l'écriture de l'échange : les deux partent du front
 * sans s'attendre. Une réponse rangée « appliquée » dont le journal sait déjà l'annulation passe alors en « Annulée ».
 * L'échange est déjà rangé : un échec ici se journalise sans faire échouer la route, sinon le front le renverrait pour rien.
 */
async function settleUndone(deps: ConversationDeps, userId: string, messages: StoredMessage[]): Promise<void> {
  const applied = messages.flatMap(({ role, requestId, result }) => (role === 'chopy' && requestId && result === 'applied' ? [requestId] : []));
  try {
    for (const requestId of await deps.journal.undoneAmong(userId, applied)) await deps.conversations.markUndone(userId, requestId);
  } catch (error) {
    deps.logFailure(`annulation non reportée dans l'historique, utilisateur ${userId}`, error);
  }
}

/** `POST api/assistant/conversations/:id/messages` : crée la conversation au premier échange, puis ajoute. */
export async function appendMessages(deps: ConversationDeps, id: unknown, raw: unknown, cookie: string | undefined): Promise<AppendOutcome> {
  const parsedId = idSchema.safeParse(id);
  const parsed = appendSchema.safeParse(raw);
  if (!parsedId.success || !parsed.success) return failure(400, 'invalid_body');
  const who = await writer(deps, cookie);
  if ('status' in who) return who;
  const appended = await deps.conversations.append(who.userId, { id: parsedId.data, ...parsed.data }, who.now);
  if (appended.kind === 'deleted') return failure(410, 'conversation_deleted');
  if (appended.kind === 'taken') return failure(409, 'conversation_taken');
  await settleUndone(deps, who.userId, parsed.data.messages);
  return { status: 200, body: { requests: appended.requests, updatedAt: appended.updatedAt } };
}

/** `DELETE api/assistant/conversations/:id` : 204, que la conversation existe encore ou non. */
export async function removeConversation(deps: ConversationDeps, id: unknown, cookie: string | undefined): Promise<RemoveOutcome> {
  const parsed = idSchema.safeParse(id);
  if (!parsed.success) return failure(400, 'invalid_body');
  const who = await writer(deps, cookie);
  if ('status' in who) return who;
  await deps.conversations.remove(who.userId, parsed.data, who.now);
  return { status: 204, body: undefined };
}
