import type { Db } from 'mongodb';
import { describe, expect, it, vi } from 'vitest';
import { AssistantConversations } from './conversations';
import { type EraseDeps, eraseAccount } from './erase';
import { AssistantJournal } from './journal';
import { AssistantStore, quotaKeysOf } from './store';

const SECRET = 'a'.repeat(64);
const USER_ID = '6512bd43d9caa6e02c990b0a';

function deps() {
  const conversations = { erase: vi.fn<EraseDeps['conversations']['erase']>(async () => 3) };
  const journal = { erase: vi.fn<EraseDeps['journal']['erase']>(async () => 12) };
  const store = { erase: vi.fn<EraseDeps['store']['erase']>(async () => 4) };
  const notes = { erase: vi.fn<EraseDeps['notes']['erase']>(async () => 1) };
  const logFailure = vi.fn<EraseDeps['logFailure']>();
  const all: EraseDeps = { secret: SECRET, conversations, journal, store, notes, logFailure };
  return { all, conversations, journal, store, notes, logFailure };
}

const untouched = ({ conversations, journal, store, notes }: ReturnType<typeof deps>) => {
  expect(notes.erase).not.toHaveBeenCalled();
  expect(conversations.erase).not.toHaveBeenCalled();
  expect(journal.erase).not.toHaveBeenCalled();
  expect(store.erase).not.toHaveBeenCalled();
};

describe('POST api/assistant/internal/erase', () => {
  it('supprime conversations, journal, compteurs et carnet du compte, et rend ce qui est parti', async () => {
    const one = deps();
    expect(await eraseAccount(one.all, { userId: USER_ID }, SECRET)).toEqual({ status: 200, body: { removed: { conversations: 3, journal: 12, quota: 4, notes: 1 } } });
    expect(one.conversations.erase).toHaveBeenCalledWith(USER_ID);
    expect(one.journal.erase).toHaveBeenCalledWith(USER_ID);
    expect(one.store.erase).toHaveBeenCalledWith(USER_ID);
    expect(one.notes.erase).toHaveBeenCalledWith(USER_ID);
  });

  it('sans secret configuré : 503, la route est fermée, rien n’est supprimé', async () => {
    for (const secret of [undefined, '']) {
      const one = deps();
      one.all.secret = secret;
      expect(await eraseAccount(one.all, { userId: USER_ID }, SECRET)).toEqual({ status: 503, body: { error: 'erase_unconfigured' } });
      untouched(one);
    }
  });

  it('en-tête absent, vide, faux, plus court ou plus long : 401, rien n’est supprimé', async () => {
    for (const header of [undefined, '', 'b'.repeat(64), SECRET.slice(1), `${SECRET}a`, [SECRET, SECRET]]) {
      const one = deps();
      expect(await eraseAccount(one.all, { userId: USER_ID }, header)).toEqual({ status: 401, body: { error: 'unauthenticated' } });
      untouched(one);
    }
  });

  it('le secret se vérifie avant le corps : un corps invalide sans secret reste 401', async () => {
    const one = deps();
    expect(await eraseAccount(one.all, { nope: true }, 'faux')).toEqual({ status: 401, body: { error: 'unauthenticated' } });
  });

  it('userId absent, vide, trop long, d’un autre type ou porteur de métacaractères : 400, rien n’est supprimé', async () => {
    for (const body of [undefined, null, {}, { userId: '' }, { userId: 'x'.repeat(65) }, { userId: 42 }, { userId: '.*' }, { userId: 'a:b' }, { userId: USER_ID, extra: 1 }]) {
      const one = deps();
      expect(await eraseAccount(one.all, body, SECRET)).toEqual({ status: 400, body: { error: 'invalid_body' } });
      untouched(one);
    }
  });

  it('une suppression en échec : 500 pour que le HUB relance, l’erreur journalisée sans le compte en clair dans la réponse', async () => {
    const one = deps();
    one.journal.erase.mockRejectedValueOnce(new Error('mongo down'));
    expect(await eraseAccount(one.all, { userId: USER_ID }, SECRET)).toEqual({ status: 500, body: { error: 'erase_failed' } });
    expect(one.logFailure).toHaveBeenCalledWith(`purge du compte ${USER_ID}`, expect.any(Error));
  });

  it('idempotente : un compte déjà purgé rend des zéros', async () => {
    const one = deps();
    one.conversations.erase.mockResolvedValue(0);
    one.journal.erase.mockResolvedValue(0);
    one.store.erase.mockResolvedValue(0);
    one.notes.erase.mockResolvedValue(0);
    expect(await eraseAccount(one.all, { userId: USER_ID }, SECRET)).toEqual({ status: 200, body: { removed: { conversations: 0, journal: 0, quota: 0, notes: 0 } } });
  });
});

describe('quotaKeysOf', () => {
  it('ancrée au début, suivie du séparateur : un compte n’attrape jamais les clés d’un autre', () => {
    const keys = quotaKeysOf(USER_ID);
    expect(keys.test(`${USER_ID}:p:2026-12-01T00:00:00.000Z`)).toBe(true);
    expect(keys.test(`${USER_ID}:r:7d3e2f1a`)).toBe(true);
    expect(keys.test(`${USER_ID}:b`)).toBe(true);
    expect(keys.test(`${USER_ID}0:b`)).toBe(false);
    expect(keys.test(`x${USER_ID}:b`)).toBe(false);
    expect(keys.test(USER_ID)).toBe(false);
  });

  it('échappe les métacaractères', () => {
    expect(quotaKeysOf('a.b').test('axb:p')).toBe(false);
    expect(quotaKeysOf('a.b').test('a.b:p')).toBe(true);
  });
});

describe('erase des trois collections', () => {
  function fakeDb(deletedCount: number) {
    const deleted: string[] = [];
    const deleteMany = vi.fn<(filter: unknown) => Promise<{ deletedCount: number }>>(async () => ({ deletedCount }));
    const collection = (name: string) => ({
      deleteMany: (filter: unknown) => {
        deleted.push(name);
        return deleteMany(filter);
      },
    });
    return { db: { collection } as unknown as Db, deleteMany, deleted };
  }

  it('conversations : toutes celles du compte, pierres tombales comprises (aucun filtre sur deletedAt)', async () => {
    const { db, deleteMany, deleted } = fakeDb(3);
    expect(await new AssistantConversations(db).erase(USER_ID)).toBe(3);
    expect(deleted).toEqual(['assistant_conversations']);
    expect(deleteMany).toHaveBeenCalledWith({ userId: USER_ID });
  });

  it('journal : toutes les lignes du compte', async () => {
    const { db, deleteMany, deleted } = fakeDb(12);
    expect(await new AssistantJournal(db).erase(USER_ID)).toBe(12);
    expect(deleted).toEqual(['assistant_journal']);
    expect(deleteMany).toHaveBeenCalledWith({ userId: USER_ID });
  });

  it('forfait : les seules clés préfixées par le compte, jamais le budget global', async () => {
    const { db, deleteMany, deleted } = fakeDb(4);
    expect(await new AssistantStore(db).erase(USER_ID)).toBe(4);
    expect(deleted).toEqual(['assistant_quota']);
    expect(deleteMany).toHaveBeenCalledWith({ _id: { $regex: quotaKeysOf(USER_ID) } });
  });
});
