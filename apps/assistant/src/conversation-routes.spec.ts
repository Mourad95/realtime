import { describe, expect, it, vi } from 'vitest';
import { NOW, REQUEST_ID, USER } from '../test/service-deps';
import { appendMessages, type ConversationDeps, listConversations, readConversation, removeConversation, TEXT_MAX } from './conversation-routes';
import type { IdentityResult } from './identity';

const ID = '0b9a6f3e-1c2d-4e5f-8a7b-6c5d4e3f2a1b';
const MESSAGE_ID = '5a4b3c2d-1e0f-4a9b-8c7d-6e5f4a3b2c1d';
const SUPPORT: IdentityResult = { kind: 'user', identity: { userId: 'u1', plan: 'free', support: true, renewsAt: null } };

function deps(who: IdentityResult = USER) {
  const conversations = {
    list: vi.fn<ConversationDeps['conversations']['list']>(async () => [{ id: ID, title: 'tempo 90', requests: 1, updatedAt: NOW }]),
    read: vi.fn<ConversationDeps['conversations']['read']>(async () => ({ _id: ID, scoreId: 's1', title: 'tempo 90', messages: [] })),
    append: vi.fn<ConversationDeps['conversations']['append']>(async () => ({ kind: 'appended', requests: 2, updatedAt: NOW })),
    remove: vi.fn<ConversationDeps['conversations']['remove']>(async () => undefined),
    markUndone: vi.fn<ConversationDeps['conversations']['markUndone']>(async () => undefined),
  };
  const journal = { undoneAmong: vi.fn<ConversationDeps['journal']['undoneAmong']>(async () => []) };
  const store = { writeThrottle: vi.fn<ConversationDeps['store']['writeThrottle']>(async () => null) };
  const logFailure = vi.fn<ConversationDeps['logFailure']>();
  const all: ConversationDeps = { identify: vi.fn<ConversationDeps['identify']>(async () => who), conversations, journal, store, logFailure, now: () => NOW };
  return { all, conversations, journal, store, logFailure };
}

const message = (over: Record<string, unknown> = {}) => ({ id: MESSAGE_ID, role: 'user', text: 'tempo 90', at: '2026-11-11T10:00:00.000Z', surface: 'score', ...over });
const exchange = (over: Record<string, unknown> = {}) => ({ scoreId: 's1', messages: [message()], ...over });

describe('les refus de l’identité, sur les quatre routes', () => {
  const calls = [
    (all: ConversationDeps) => listConversations(all, 's1', 'c'),
    (all: ConversationDeps) => readConversation(all, ID, 'c'),
    (all: ConversationDeps) => appendMessages(all, ID, exchange(), 'c'),
    (all: ConversationDeps) => removeConversation(all, ID, 'c'),
  ];

  it('anonyme 401, HUB indisponible 503, session de support 403 ; rien n’est lu ni écrit', async () => {
    for (const call of calls) {
      const anonymous = deps({ kind: 'anonymous' });
      expect(await call(anonymous.all)).toEqual({ status: 401, body: { error: 'unauthenticated' } });
      const unavailable = deps({ kind: 'unavailable', detail: 'hub 502' });
      expect(await call(unavailable.all)).toEqual({ status: 503, body: { error: 'assistant_unavailable' } });
      const support = deps(SUPPORT);
      expect(await call(support.all)).toEqual({ status: 403, body: { error: 'support_session' } });
      for (const one of [anonymous, unavailable, support]) {
        expect(one.store.writeThrottle).not.toHaveBeenCalled();
        for (const method of Object.values(one.conversations)) expect(method).not.toHaveBeenCalled();
      }
    }
  });
});

describe('GET api/assistant/conversations', () => {
  it('la liste de la transcription pour le compte qui appelle', async () => {
    const { all, conversations } = deps();
    expect(await listConversations(all, 's1', 'c')).toEqual({ status: 200, body: { conversations: [{ id: ID, title: 'tempo 90', requests: 1, updatedAt: NOW }] } });
    expect(conversations.list).toHaveBeenCalledWith('u1', 's1');
    expect(all.identify).toHaveBeenCalledWith('c');
  });

  it('scoreId absent, vide, trop long ou répété : 400 sans demander l’identité', async () => {
    const { all } = deps();
    for (const scoreId of [undefined, '', 'x'.repeat(65), ['s1', 's2']]) expect(await listConversations(all, scoreId, 'c')).toEqual({ status: 400, body: { error: 'invalid_body' } });
    expect(all.identify).not.toHaveBeenCalled();
  });
});

describe('GET api/assistant/conversations/:id', () => {
  it('la conversation, sous son id', async () => {
    const { all, conversations } = deps();
    expect(await readConversation(all, ID, 'c')).toEqual({ status: 200, body: { id: ID, scoreId: 's1', title: 'tempo 90', messages: [] } });
    expect(conversations.read).toHaveBeenCalledWith('u1', ID);
  });

  it('absente, supprimée ou d’un autre compte : 404 ; id qui n’est pas un UUID : 400', async () => {
    const { all, conversations } = deps();
    conversations.read.mockResolvedValue(null);
    expect(await readConversation(all, ID, 'c')).toEqual({ status: 404, body: { error: 'not_found' } });
    expect(await readConversation(all, 'c1', 'c')).toEqual({ status: 400, body: { error: 'invalid_body' } });
  });
});

describe('POST api/assistant/conversations/:id/messages', () => {
  it('range l’échange pour le compte qui appelle, à l’heure du service ; rend le compte de demandes', async () => {
    const { all, conversations, store } = deps();
    const answer = message({ id: '6b5c4d3e-2f1a-4b0c-9d8e-7f6a5b4c3d2e', role: 'chopy', text: 'Fait.', requestId: REQUEST_ID, bars: [1, 2], result: 'applied', surface: 'roll' });
    expect(await appendMessages(all, ID, exchange({ messages: [message(), answer] }), 'c')).toEqual({ status: 200, body: { requests: 2, updatedAt: NOW } });
    expect(store.writeThrottle).toHaveBeenCalledWith('u1', NOW);
    const at = new Date('2026-11-11T10:00:00.000Z');
    expect(conversations.append).toHaveBeenCalledWith(
      'u1',
      { id: ID, scoreId: 's1', messages: [{ ...message(), at }, { ...answer, at }] },
      NOW,
    );
  });

  it('annulation arrivée avant l’échange : la réponse appliquée que le journal sait annulée passe en « Annulée »', async () => {
    const { all, conversations, journal } = deps();
    const other = '8d7e6f5a-4b3c-4d2e-9f1a-0b9c8d7e6f5a';
    const answer = (id: string, requestId: string, result?: string) => message({ id, role: 'chopy', text: 'Fait.', requestId, ...(result ? { result } : {}) });
    journal.undoneAmong.mockResolvedValue([REQUEST_ID]);
    const messages = [message(), answer('6b5c4d3e-2f1a-4b0c-9d8e-7f6a5b4c3d2e', REQUEST_ID, 'applied'), answer('7c6d5e4f-3a2b-4c1d-8e9f-0a1b2c3d4e5f', other)];
    expect(await appendMessages(all, ID, exchange({ messages }), 'c')).toMatchObject({ status: 200 });
    expect(journal.undoneAmong).toHaveBeenCalledWith('u1', [REQUEST_ID]);
    expect(conversations.markUndone.mock.calls).toEqual([['u1', REQUEST_ID]]);
  });

  it('sans réponse appliquée, aucune annulation à reporter ; un refus d’écriture ne lit pas le journal', async () => {
    const { all, conversations, journal } = deps();
    await appendMessages(all, ID, exchange(), 'c');
    expect(journal.undoneAmong).toHaveBeenCalledWith('u1', []);
    expect(conversations.markUndone).not.toHaveBeenCalled();
    journal.undoneAmong.mockClear();
    conversations.append.mockResolvedValueOnce({ kind: 'taken' });
    await appendMessages(all, ID, exchange(), 'c');
    expect(journal.undoneAmong).not.toHaveBeenCalled();
  });

  it('échec du report d’annulation : l’échange rangé rend quand même 200, l’échec se journalise', async () => {
    const { all, conversations, journal, logFailure } = deps();
    const failure = new Error('mongo down');
    journal.undoneAmong.mockRejectedValueOnce(failure);
    const answer = message({ id: '6b5c4d3e-2f1a-4b0c-9d8e-7f6a5b4c3d2e', role: 'chopy', text: 'Fait.', requestId: REQUEST_ID, result: 'applied' });
    expect(await appendMessages(all, ID, exchange({ messages: [message(), answer] }), 'c')).toEqual({ status: 200, body: { requests: 2, updatedAt: NOW } });
    expect(logFailure).toHaveBeenCalledWith("annulation non reportée dans l'historique, utilisateur u1", failure);
    journal.undoneAmong.mockResolvedValueOnce([REQUEST_ID]);
    conversations.markUndone.mockRejectedValueOnce(failure);
    expect(await appendMessages(all, ID, exchange({ messages: [message(), answer] }), 'c')).toMatchObject({ status: 200 });
    expect(logFailure).toHaveBeenCalledTimes(2);
  });

  it('le texte se coupe à 2000 caractères ; un champ inconnu ne se range pas', async () => {
    const { all, conversations } = deps();
    await appendMessages(all, ID, exchange({ messages: [message({ text: 'a'.repeat(TEXT_MAX + 50), prompt: 'secret' })] }), 'c');
    const [stored] = conversations.append.mock.calls[0]![1].messages;
    expect(stored?.text).toHaveLength(TEXT_MAX);
    expect(stored).not.toHaveProperty('prompt');
  });

  it('corps invalide : 400 sans identité ni écriture', async () => {
    const { all, conversations } = deps();
    const bodies = [
      null,
      exchange({ messages: [] }),
      exchange({ messages: Array.from({ length: 5 }, () => message()) }),
      exchange({ scoreId: '' }),
      exchange({ messages: [message({ role: 'system' })] }),
      exchange({ messages: [message({ at: 'hier' })] }),
      exchange({ messages: [message({ surface: 'tab' })] }),
      exchange({ messages: [message({ id: 'm1' })] }),
      exchange({ messages: [message({ bars: [0] })] }),
      exchange({ messages: [message({ result: 'kept' })] }),
    ];
    for (const raw of bodies) expect(await appendMessages(all, ID, raw, 'c')).toEqual({ status: 400, body: { error: 'invalid_body' } });
    expect(await appendMessages(all, 'c1', exchange(), 'c')).toEqual({ status: 400, body: { error: 'invalid_body' } });
    expect(all.identify).not.toHaveBeenCalled();
    expect(conversations.append).not.toHaveBeenCalled();
  });

  it('id pris ailleurs : 409 ; conversation supprimée : 410', async () => {
    const { all, conversations } = deps();
    conversations.append.mockResolvedValueOnce({ kind: 'taken' });
    expect(await appendMessages(all, ID, exchange(), 'c')).toEqual({ status: 409, body: { error: 'conversation_taken' } });
    conversations.append.mockResolvedValueOnce({ kind: 'deleted' });
    expect(await appendMessages(all, ID, exchange(), 'c')).toEqual({ status: 410, body: { error: 'conversation_deleted' } });
  });

  it('au-delà des écritures de l’heure : 429 avec l’heure de reprise, rien n’est écrit', async () => {
    const { all, conversations, store } = deps();
    store.writeThrottle.mockResolvedValue(new Date('2026-11-05T11:00:00Z'));
    expect(await appendMessages(all, ID, exchange(), 'c')).toEqual({ status: 429, body: { error: 'rate_limited', resetsAt: '2026-11-05T11:00:00.000Z' } });
    expect(conversations.append).not.toHaveBeenCalled();
  });
});

describe('DELETE api/assistant/conversations/:id', () => {
  it('204 ; la suppression porte le compte qui appelle et l’heure du service', async () => {
    const { all, conversations, store } = deps();
    expect(await removeConversation(all, ID, 'c')).toEqual({ status: 204, body: undefined });
    expect(conversations.remove).toHaveBeenCalledWith('u1', ID, NOW);
    expect(store.writeThrottle).toHaveBeenCalledWith('u1', NOW);
  });

  it('id invalide : 400 ; plafond d’écritures atteint : 429 sans suppression', async () => {
    const { all, conversations, store } = deps();
    expect(await removeConversation(all, 'c1', 'c')).toEqual({ status: 400, body: { error: 'invalid_body' } });
    store.writeThrottle.mockResolvedValue(new Date('2026-11-05T11:00:00Z'));
    expect(await removeConversation(all, ID, 'c')).toMatchObject({ status: 429 });
    expect(conversations.remove).not.toHaveBeenCalled();
  });
});
