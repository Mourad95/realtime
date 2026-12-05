import { type Db, ObjectId } from 'mongodb';
import { describe, expect, it, vi } from 'vitest';
import { internalUserIds, withoutInternalAccounts } from './internal-accounts';

const INTERNAL = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const CLIENT = 'bbbbbbbbbbbbbbbbbbbbbbbb';

type UserRow = { _id: ObjectId; legacyId?: string };

function fakeUsersDb(internal: string[], legacy: Record<string, string> = {}) {
  const rows = (): UserRow[] => internal.map((id) => ({ _id: new ObjectId(id), ...(legacy[id] ? { legacyId: legacy[id] } : {}) }));
  const toArray = vi.fn<() => Promise<UserRow[]>>(async () => rows());
  const find = vi.fn<(filter: unknown, options?: unknown) => { toArray: typeof toArray }>(() => ({ toArray }));
  const collection = vi.fn<(name: string) => { find: typeof find }>(() => ({ find }));
  return { db: { collection } as unknown as Db, collection, find };
}

const fact = (id: string, userId?: unknown) => ({ _id: id, type: 'account.signed_up', payload: { userId } });
const filterFor = (ids: string[]) => ({
  isInternal: true,
  $or: [{ _id: { $in: ids.map((id) => new ObjectId(id)) } }, { legacyId: { $in: ids, $gt: '' } }],
});

describe('internalUserIds', () => {
  it('une requête sur users, ids convertis, comptes marqués seuls', async () => {
    const { db, collection, find } = fakeUsersDb([INTERNAL]);
    expect(await internalUserIds(db, [INTERNAL, CLIENT])).toEqual(new Set([INTERNAL]));
    expect(collection).toHaveBeenCalledWith('users');
    expect(find).toHaveBeenCalledWith(filterFor([INTERNAL, CLIENT]), { projection: { _id: 1, legacyId: 1 } });
  });

  it("un id api-legacy (facturation du Stripe legacy) retrouve le compte par legacyId", async () => {
    const LEGACY = 'cccccccccccccccccccccccc';
    const { db } = fakeUsersDb([INTERNAL], { [INTERNAL]: LEGACY.toUpperCase() });
    expect(await internalUserIds(db, [LEGACY])).toEqual(new Set([INTERNAL, LEGACY]));
  });

  it('au-delà de 1000 ids, une requête par tranche', async () => {
    const ids = Array.from({ length: 2001 }, (_, i) => i.toString(16).padStart(24, '0'));
    const { db, find } = fakeUsersDb([]);
    await internalUserIds(db, ids);
    type Filter = { $or: [unknown, { legacyId: { $in: string[] } }] };
    expect(find.mock.calls.map(([filter]) => (filter as Filter).$or[1].legacyId.$in.length)).toEqual([1000, 1000, 1]);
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
    expect(find.mock.calls[0]?.[0]).toEqual(filterFor([INTERNAL, CLIENT]));
  });

  it('aucun compte interne : les faits passent tels quels', async () => {
    const { db } = fakeUsersDb([]);
    const facts = [fact('c', CLIENT)];
    expect(await withoutInternalAccounts(db, facts)).toBe(facts);
  });
});
