import { type Db, ObjectId } from 'mongodb';
import { describe, expect, it, vi } from 'vitest';
import { internalUserIds, withoutInternalAccounts } from './internal-accounts';

const INTERNAL = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const CLIENT = 'bbbbbbbbbbbbbbbbbbbbbbbb';

function fakeUsersDb(internal: string[]) {
  const toArray = vi.fn<() => Promise<{ _id: ObjectId }[]>>(async () => internal.map((id) => ({ _id: new ObjectId(id) })));
  const find = vi.fn<(filter: unknown, options?: unknown) => { toArray: typeof toArray }>(() => ({ toArray }));
  const collection = vi.fn<(name: string) => { find: typeof find }>(() => ({ find }));
  return { db: { collection } as unknown as Db, collection, find };
}

const fact = (id: string, userId?: unknown) => ({ _id: id, type: 'account.signed_up', payload: { userId } });

describe('internalUserIds', () => {
  it('une requête sur users, ids convertis, comptes marqués seuls', async () => {
    const { db, collection, find } = fakeUsersDb([INTERNAL]);
    expect(await internalUserIds(db, [INTERNAL, CLIENT])).toEqual(new Set([INTERNAL]));
    expect(collection).toHaveBeenCalledWith('users');
    expect(find).toHaveBeenCalledWith(
      { _id: { $in: [new ObjectId(INTERNAL), new ObjectId(CLIENT)] }, isInternal: true },
      { projection: { _id: 1 } },
    );
  });

  it('aucun id : aucune requête', async () => {
    const { db, find } = fakeUsersDb([]);
    expect(await internalUserIds(db, [])).toEqual(new Set());
    expect(find).not.toHaveBeenCalled();
  });
});

describe('withoutInternalAccounts', () => {
  it('retire les faits des comptes internes, garde les autres et ceux sans compte', async () => {
    const { db, find } = fakeUsersDb([INTERNAL]);
    const facts = [fact('i', INTERNAL.toUpperCase()), fact('c', CLIENT), fact('none'), fact('bad', 'x'), { _id: 'nopayload' }];
    expect((await withoutInternalAccounts(db, facts)).map((f) => f._id)).toEqual(['c', 'none', 'bad', 'nopayload']);
    expect(find.mock.calls[0]?.[0]).toEqual({ _id: { $in: [new ObjectId(INTERNAL), new ObjectId(CLIENT)] }, isInternal: true });
  });

  it('aucun compte interne : les faits passent tels quels', async () => {
    const { db } = fakeUsersDb([]);
    const facts = [fact('c', CLIENT)];
    expect(await withoutInternalAccounts(db, facts)).toBe(facts);
  });
});
