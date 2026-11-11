import type { Db } from 'mongodb';
import { describe, expect, it, vi } from 'vitest';
import { AssistantStore, BLOCK_MS, DAY_MAX, HOUR_MAX, OFFENSE_MAX, MONTHLY, periodEnd, TURN_TTL_MS } from './store';

type Doc = Record<string, unknown> & { _id: string };
type Update = { $inc?: Record<string, number>; $max?: Record<string, number>; $setOnInsert?: Record<string, unknown>; $set?: Record<string, unknown>; $addToSet?: Record<string, unknown> };

const test = (value: unknown, want: unknown) => {
  if (!want || typeof want !== 'object' || want instanceof Date) return value === want;
  const op = want as { $in?: unknown[]; $lt?: number; $gt?: number | Date; $lte?: Date; $ne?: unknown };
  if (op.$in) return op.$in.includes(value);
  if (op.$lte) return value instanceof Date && value <= op.$lte;
  // Sur un tableau, `$ne` exige qu'aucun élément ne vaille la valeur (sémantique Mongo).
  if ('$ne' in op) return Array.isArray(value) ? !value.includes(op.$ne) : value !== op.$ne;
  if (op.$gt instanceof Date) return value instanceof Date && value > op.$gt;
  if (op.$lt !== undefined) return typeof value === 'number' && value < op.$lt;
  return typeof value === 'number' && value > (op.$gt as number);
};

/**
 * Une collection en mémoire : le sous-ensemble d'opérations du store, avec la sémantique Mongo de `$inc`, des
 * filtres et de l'upsert (un document présent mais hors filtre fait échouer l'insertion : clé en double, E11000).
 */
function memoryCollection() {
  const docs = new Map<string, Doc>();
  const matches = (doc: Doc, filter: Record<string, unknown>) => Object.entries(filter).every(([key, want]) => test(doc[key], want));
  const apply = (doc: Doc, { $inc = {}, $max = {}, $set = {}, $addToSet = {} }: Update) => {
    for (const [key, item] of Object.entries($addToSet)) doc[key] = [...new Set([...((doc[key] as unknown[] | undefined) ?? []), item])];
    for (const [key, by] of Object.entries($inc)) doc[key] = ((doc[key] as number | undefined) ?? 0) + by;
    for (const [key, floor] of Object.entries($max)) doc[key] = Math.max((doc[key] as number | undefined) ?? floor, floor);
    Object.assign(doc, $set);
  };
  return {
    docs,
    createIndex: vi.fn<() => Promise<string>>(async () => 'ok'),
    insertOne: vi.fn<(doc: unknown) => Promise<{ acknowledged: boolean; doc: unknown }>>(async (doc) => ({ acknowledged: true, doc })),
    findOne: async ({ _id }: { _id: string }) => docs.get(_id) ?? null,
    findOneAndUpdate: async (filter: Record<string, unknown> & { _id: string }, update: Update, options: { upsert?: boolean } = {}) => {
      const found = docs.get(filter._id);
      if (found && !matches(found, filter)) {
        if (options.upsert) throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
        return null;
      }
      if (!found && !options.upsert) return null;
      const doc = found ?? { _id: filter._id, ...update.$setOnInsert };
      apply(doc, update);
      docs.set(filter._id, doc);
      return { ...doc };
    },
    updateOne: async (filter: Record<string, unknown>, update: Update, options: { upsert?: boolean } = {}) => {
      let doc = [...docs.values()].find((candidate) => matches(candidate, filter));
      const matchedCount = doc ? 1 : 0;
      const upserted = !doc && options.upsert === true;
      if (upserted) docs.set(filter._id as string, (doc = { _id: filter._id as string, ...update.$setOnInsert }));
      // MongoDB applique aussi les autres opérateurs au document inséré.
      if (doc) apply(doc, update);
      return { matchedCount, modifiedCount: matchedCount, upsertedCount: upserted ? 1 : 0 };
    },
    updateMany: async (filter: Record<string, unknown>, update: Update) => {
      const hit = [...docs.values()].filter((candidate) => matches(candidate, filter));
      hit.forEach((doc) => apply(doc, update));
      return { modifiedCount: hit.length };
    },
  };
}

function setup() {
  const collections = { assistant_quota: memoryCollection(), assistant_budget: memoryCollection() };
  const db = { collection: (name: keyof typeof collections) => collections[name] } as unknown as Db;
  return { store: new AssistantStore(db), ...collections };
}

const NOW = new Date('2026-11-05T10:15:00Z');
const at = (iso: string) => new Date(iso);
const turn = (requestId: string, request = 'tempo 90') => ({ requestId, request });
const U = { userId: 'u', plan: 'free' as const, renewsAt: null };

describe('AssistantStore', () => {
  it('index : expiration des compteurs', async () => {
    const { store, assistant_quota } = setup();
    await store.ensureIndexes();
    expect(assistant_quota.createIndex.mock.calls).toEqual([[{ expiresAt: 1 }, { expireAfterSeconds: 0 }]]);
  });

  it('quota par plan, remis à zéro avec les crédits de transcription', async () => {
    expect(MONTHLY).toEqual({ free: 10, solo: 50, galaxy: 500, universe: 2000 });
    const RECHARGE = '2026-11-18T09:30:00.000Z';
    const { store } = setup();
    expect(await store.quota('u', 'solo', RECHARGE, NOW)).toEqual({ plan: 'solo', limit: 50, used: 0, renewsAt: RECHARGE });
    await store.reserve('u', 'solo', RECHARGE, NOW);
    await store.reserve('u', 'solo', RECHARGE, NOW);
    expect(await store.quota('u', 'solo', RECHARGE, NOW)).toMatchObject({ used: 2 });
    // Changement de plan sans changer de date de recharge : le compteur entamé reste.
    expect(await store.quota('u', 'galaxy', RECHARGE, NOW)).toEqual({ plan: 'galaxy', limit: 500, used: 2, renewsAt: RECHARGE });
    // Le HUB a rechargé : nouvelle date, compteur neuf.
    expect(await store.quota('u', 'solo', '2026-12-18T09:30:00.000Z', at('2026-11-18T09:31:00Z'))).toMatchObject({ used: 0 });
    expect(await store.quota('autre', 'solo', RECHARGE, NOW)).toMatchObject({ used: 0 });
  });

  it('lastAt : la période date sa dernière demande, le reste du document ne bouge pas', async () => {
    const { store, assistant_quota } = setup();
    const RECHARGE = '2026-11-18T09:30:00.000Z';
    const id = `u:p:${RECHARGE}`;
    await store.reserve('u', 'solo', RECHARGE, NOW);
    const first = { ...assistant_quota.docs.get(id) };
    expect(first).toMatchObject({ count: 1, lastAt: NOW });
    const later = at('2026-11-06T08:00:00Z');
    await store.reserve('u', 'solo', RECHARGE, later);
    expect(assistant_quota.docs.get(id)).toEqual({ ...first, count: 2, lastAt: later });
    // Rendre une place n'est pas une activité.
    await store.releaseSlot('u', RECHARGE, at('2026-11-07T08:00:00Z'));
    expect(assistant_quota.docs.get(id)).toMatchObject({ count: 1, lastAt: later });
    // Livraison retenue puis règlement : chacun date la période.
    const account = { userId: 'u', plan: 'solo' as const, renewsAt: RECHARGE };
    const opened = at('2026-11-08T08:00:00Z');
    await store.remember(account, turn('r1'), opened);
    expect(assistant_quota.docs.get(id)).toMatchObject({ open: 1, lastAt: opened });
    const settled = at('2026-11-09T08:00:00Z');
    await store.settle(account, 'r1', settled);
    expect(assistant_quota.docs.get(id)).toMatchObject({ lastAt: settled });
    // Les fenêtres du débit n'ont pas de lastAt.
    await store.throttle('u', NOW);
    expect(assistant_quota.docs.get(`u:d:2026-11-05`)).not.toHaveProperty('lastAt');
  });

  it('lastAt : un règlement après renouvellement ne date pas la période close', async () => {
    const { store, assistant_quota } = setup();
    const OLD = '2026-11-18T09:30:00.000Z';
    const NEW = '2026-12-18T09:30:00.000Z';
    const delivered = at('2026-11-17T08:00:00Z');
    await store.remember({ userId: 'u', plan: 'solo', renewsAt: OLD }, turn('r1'), delivered);
    const settled = at('2026-11-18T10:00:00Z');
    await store.settle({ userId: 'u', plan: 'solo', renewsAt: NEW }, 'r1', settled);
    expect(assistant_quota.docs.get(`u:p:${OLD}`)).toMatchObject({ open: 0, lastAt: delivered });
    expect(assistant_quota.docs.get(`u:p:${NEW}`)).toMatchObject({ count: 1, lastAt: settled });
  });

  it('lastAt : la fermeture d’une demande déjà comptée date sa période, sans recompter', async () => {
    const { store, assistant_quota } = setup();
    const id = 'u:p:2026-12-01T00:00:00.000Z';
    assistant_quota.docs.set(id, { _id: id, count: 0, open: MONTHLY.free, expiresAt: NOW });
    expect(await store.remember(U, turn('trop'), NOW)).toBe(true);
    const settled = at('2026-11-06T08:00:00Z');
    await store.settle(U, 'trop', settled);
    expect(assistant_quota.docs.get(id)).toMatchObject({ count: 0, open: MONTHLY.free, lastAt: settled });
  });

  it('sans recharge (gratuit, essai, pause) : le 1er du mois (UTC)', async () => {
    expect(periodEnd(null, NOW)).toEqual(at('2026-12-01T00:00:00Z'));
    expect(periodEnd(null, at('2026-12-31T23:59:59Z'))).toEqual(at('2027-01-01T00:00:00Z'));
    const { store } = setup();
    expect(await store.quota('u', 'free', null, NOW)).toEqual({ plan: 'free', limit: 10, used: 0, renewsAt: '2026-12-01T00:00:00.000Z' });
  });

  it('réserve une place avant l’appel, jamais au-delà du forfait ; une place rendue se reprend', async () => {
    const { store, assistant_quota } = setup();
    const RECHARGE = '2026-11-18T09:30:00.000Z';
    for (let used = 1; used <= MONTHLY.free; used++) expect(await store.reserve('u', 'free', RECHARGE, NOW)).toEqual({ plan: 'free', limit: 10, used, renewsAt: RECHARGE });
    expect(await store.reserve('u', 'free', RECHARGE, NOW)).toBeNull();
    expect(await store.quota('u', 'free', RECHARGE, NOW)).toMatchObject({ used: 10 });
    await store.releaseSlot('u', RECHARGE, NOW);
    expect(await store.reserve('u', 'free', RECHARGE, NOW)).toMatchObject({ used: 10 });
    // Gardé un mois après la recharge : une recharge en retard ne remet pas à zéro.
    expect(assistant_quota.docs.get('u:p:2026-11-18T09:30:00.000Z')!.expiresAt).toEqual(at('2026-12-18T09:30:00Z'));
  });

  it('une place rendue ne fait jamais passer le compteur sous zéro', async () => {
    const { store } = setup();
    await store.releaseSlot('u', null, NOW);
    expect(await store.quota('u', 'free', null, NOW)).toMatchObject({ used: 0 });
  });

  it('les nouveaux essais d’une demande comptée se prennent trois fois (place créée, lecture, correction), avec le même texte, et se rendent', async () => {
    const { store, assistant_quota } = setup();
    expect(await store.claimRetry('u', turn('r1'))).toBe(false);
    await store.remember(U, turn('r1'), NOW);
    expect(assistant_quota.docs.get('u:r:r1')!.expiresAt).toEqual(at('2026-11-06T10:15:00Z'));
    expect(await store.claimRetry('u', turn('r1', 'autre chose'))).toBe(false);
    expect(await store.claimRetry('u', turn('r1'))).toBe(true);
    expect(await store.claimRetry('u', turn('r1'))).toBe(true);
    expect(await store.claimRetry('u', turn('r1'))).toBe(true);
    expect(await store.claimRetry('u', turn('r1'))).toBe(false);
    await store.releaseRetry('u', 'r1');
    expect(await store.claimRetry('u', turn('r1'))).toBe(true);
  });

  it('une demande retenue avant le compteur de nouveaux essais garde ses nouveaux essais', async () => {
    const { store, assistant_quota } = setup();
    await store.remember(U, turn('r1'), NOW);
    delete assistant_quota.docs.get('u:r:r1')!.retries;
    expect(await store.claimRetry('u', turn('r1'))).toBe(true);
    expect(await store.claimRetry('u', turn('r1'))).toBe(true);
    expect(await store.claimRetry('u', turn('r1'))).toBe(true);
    expect(await store.claimRetry('u', turn('r1'))).toBe(false);
  });

  it('un identifiant réemployé pour une autre demande perd son nouvel essai gratuit', async () => {
    const { store } = setup();
    await store.remember(U, turn('r1'), NOW);
    await store.remember(U, turn('r1'), NOW);
    expect(await store.claimRetry('u', turn('r1'))).toBe(false);
  });

  it('régler une demande retenue compte une fois au forfait et rend la jauge', async () => {
    const { store } = setup();
    await store.remember(U, turn('r1'), NOW);
    expect(await store.quota('u', 'free', null, NOW)).toMatchObject({ used: 0 });
    expect(await store.settle({ userId: 'u', plan: 'free', renewsAt: null }, 'r1', NOW)).toEqual({ plan: 'free', limit: 10, used: 1, renewsAt: '2026-12-01T00:00:00.000Z' });
    expect(await store.settle({ userId: 'u', plan: 'free', renewsAt: null }, 'r1', NOW)).toMatchObject({ used: 1 });
    expect(await store.quota('u', 'free', null, NOW)).toMatchObject({ used: 1 });
  });

  it('régler après le nouvel essai pris compte aussi une fois', async () => {
    const { store } = setup();
    await store.remember(U, turn('r1'), NOW);
    expect(await store.claimRetry('u', turn('r1'))).toBe(true);
    expect(await store.settle({ userId: 'u', plan: 'free', renewsAt: null }, 'r1', NOW)).toMatchObject({ used: 1 });
  });

  it('un identifiant inconnu ou celui d’un autre utilisateur ne compte rien', async () => {
    const { store } = setup();
    await store.remember(U, turn('r1'), NOW);
    expect(await store.settle({ userId: 'u', plan: 'free', renewsAt: null }, 'inconnu', NOW)).toMatchObject({ used: 0 });
    expect(await store.settle({ userId: 'autre', plan: 'free', renewsAt: null }, 'r1', NOW)).toMatchObject({ used: 0 });
    expect(await store.quota('u', 'free', null, NOW)).toMatchObject({ used: 0 });
  });

  it('une demande réglée n’a plus de nouvel essai, et ne recompte pas si son identifiant revient', async () => {
    const { store } = setup();
    await store.remember(U, turn('r1'), NOW);
    await store.settle({ userId: 'u', plan: 'free', renewsAt: null }, 'r1', NOW);
    expect(await store.claimRetry('u', turn('r1'))).toBe(false);
    await store.releaseRetry('u', 'r1');
    expect(await store.claimRetry('u', turn('r1'))).toBe(false);
    await store.remember(U, turn('r1'), NOW);
    expect(await store.settle({ userId: 'u', plan: 'free', renewsAt: null }, 'r1', NOW)).toMatchObject({ used: 1 });
  });

  it('une modification déjà faite compte même forfait plein ; la jauge reste bornée à la limite', async () => {
    const { store, assistant_quota } = setup();
    for (let index = 0; index < MONTHLY.free; index++) await store.reserve('u', 'free', null, NOW);
    await store.remember(U, turn('r1'), NOW);
    expect(await store.settle({ userId: 'u', plan: 'free', renewsAt: null }, 'r1', NOW)).toMatchObject({ used: 10 });
    expect(assistant_quota.docs.get('u:p:2026-12-01T00:00:00.000Z')!.count).toBe(11);
    expect(await store.quota('u', 'free', null, NOW)).toMatchObject({ used: 10 });
    expect(await store.reserve('u', 'free', null, NOW)).toBeNull();
  });

  it('le compteur créé par un règlement expire comme celui d’une réservation', async () => {
    const { store, assistant_quota } = setup();
    await store.remember(U, turn('r1'), NOW);
    await store.settle({ userId: 'u', plan: 'free', renewsAt: '2026-11-18T09:30:00.000Z' }, 'r1', NOW);
    expect(assistant_quota.docs.get('u:p:2026-11-18T09:30:00.000Z')!.expiresAt).toEqual(at('2026-12-18T09:30:00Z'));
  });

  it('au-delà d’un forfait de livraisons jamais réglées, chaque livraison compte tout de suite, sans recompter au règlement', async () => {
    const { store, assistant_quota } = setup();
    for (let index = 0; index < MONTHLY.free; index++) {
      await store.reserve('u', 'free', null, NOW);
      expect(await store.remember(U, turn(`r${index}`), NOW)).toBe(false);
      await store.releaseSlot('u', null, NOW);
    }
    expect(await store.quota('u', 'free', null, NOW)).toMatchObject({ used: 0 });
    await store.reserve('u', 'free', null, NOW);
    expect(await store.remember(U, turn('trop'), NOW)).toBe(true);
    expect(await store.quota('u', 'free', null, NOW)).toMatchObject({ used: 1 });
    expect(await store.settle(U, 'trop', NOW)).toMatchObject({ used: 1 });
    expect(assistant_quota.docs.get('u:p:2026-12-01T00:00:00.000Z')).toMatchObject({ count: 1, open: MONTHLY.free });
  });

  it('un client qui règle ses modifications ne paie jamais à la livraison', async () => {
    const { store, assistant_quota } = setup();
    for (let index = 0; index < 2 * MONTHLY.free; index++) {
      expect(await store.remember(U, turn(`r${index}`), NOW)).toBe(false);
      await store.settle(U, `r${index}`, NOW);
    }
    expect(assistant_quota.docs.get('u:p:2026-12-01T00:00:00.000Z')).toMatchObject({ count: 2 * MONTHLY.free, open: 0 });
  });

  it('une livraison se ferme sur sa période, même réglée après la recharge', async () => {
    const { store, assistant_quota } = setup();
    await store.remember({ ...U, renewsAt: '2026-11-18T09:30:00.000Z' }, turn('r1'), NOW);
    await store.settle({ ...U, renewsAt: '2026-12-18T09:30:00.000Z' }, 'r1', NOW);
    expect(assistant_quota.docs.get('u:p:2026-11-18T09:30:00.000Z')).toMatchObject({ open: 0 });
    expect(assistant_quota.docs.get('u:p:2026-12-18T09:30:00.000Z')).toMatchObject({ count: 1 });
  });

  it('une demande livrée de nouveau compte tout de suite, n’ouvre rien, et son règlement ferme sa seule livraison', async () => {
    const { store, assistant_quota } = setup();
    expect(await store.remember(U, turn('r1'), NOW)).toBe(false);
    expect(await store.remember(U, turn('r1', 'autre texte'), NOW)).toBe(true);
    expect(await store.remember(U, turn('r1'), NOW)).toBe(true);
    expect(assistant_quota.docs.get('u:r:r1')).toMatchObject({ count: 2, charged: true });
    expect(assistant_quota.docs.get('u:p:2026-12-01T00:00:00.000Z')).toMatchObject({ open: 1 });
    expect(await store.settle(U, 'r1', NOW)).toMatchObject({ used: 0 });
    expect(assistant_quota.docs.get('u:p:2026-12-01T00:00:00.000Z')).toMatchObject({ open: 0 });
  });

  it('deux livraisons simultanées du même identifiant : la seconde compte sans ouvrir de livraison', async () => {
    const { store, assistant_quota } = setup();
    // L'autre livraison insère la demande entre la relecture et l'insertion de celle-ci.
    vi.spyOn(assistant_quota, 'updateOne').mockImplementationOnce(async () => {
      expect(await store.remember(U, turn('r1'), NOW)).toBe(false);
      return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
    });
    expect(await store.remember(U, turn('r1'), NOW)).toBe(true);
    expect(assistant_quota.docs.get('u:p:2026-12-01T00:00:00.000Z')).toMatchObject({ open: 1 });
  });

  it('une demande réglée puis livrée de nouveau reste réglée et n’ouvre rien', async () => {
    const { store, assistant_quota } = setup();
    await store.remember(U, turn('r1'), NOW);
    await store.settle(U, 'r1', NOW);
    expect(await store.remember(U, turn('r1'), NOW)).toBe(true);
    expect(assistant_quota.docs.get('u:r:r1')).toMatchObject({ count: 3 });
    expect(assistant_quota.docs.get('u:p:2026-12-01T00:00:00.000Z')).toMatchObject({ count: 1, open: 0 });
    expect(await store.settle(U, 'r1', NOW)).toMatchObject({ used: 1 });
  });

  it('le règlement d’une demande ne ferme que sa livraison, pas celles des autres', async () => {
    const { store, assistant_quota } = setup();
    await store.remember(U, turn('r1'), NOW);
    await store.remember(U, turn('r2'), NOW);
    await store.settle(U, 'r1', NOW);
    expect(assistant_quota.docs.get('u:p:2026-12-01T00:00:00.000Z')).toMatchObject({ open: 1 });
  });

  it('une livraison qui compte marque sa demande après l’avoir ouverte', async () => {
    const { store, assistant_quota } = setup();
    assistant_quota.docs.set('u:p:2026-12-01T00:00:00.000Z', { _id: 'u:p:2026-12-01T00:00:00.000Z', count: 0, open: MONTHLY.free, expiresAt: NOW });
    expect(await store.remember(U, turn('trop'), NOW)).toBe(true);
    expect(assistant_quota.docs.get('u:r:trop')).toMatchObject({ count: 1, charged: true, period: 'u:p:2026-12-01T00:00:00.000Z' });
  });

  it('un règlement ne fait pas descendre les livraisons ouvertes sous zéro', async () => {
    const { store, assistant_quota } = setup();
    await store.remember(U, turn('r1'), NOW);
    assistant_quota.docs.get('u:p:2026-12-01T00:00:00.000Z')!.open = 0;
    await store.settle(U, 'r1', NOW);
    expect(assistant_quota.docs.get('u:p:2026-12-01T00:00:00.000Z')).toMatchObject({ count: 1, open: 0 });
  });

  it('une demande retenue avant les livraisons ouvertes se règle et compte une fois', async () => {
    const { store, assistant_quota } = setup();
    assistant_quota.docs.set('u:r:r1', { _id: 'u:r:r1', count: 1, expiresAt: NOW, retries: 0 });
    expect(await store.settle(U, 'r1', NOW)).toMatchObject({ used: 1 });
  });

  it('60 demandes par heure et 300 par jour ; le refusé ne consomme rien', async () => {
    expect([HOUR_MAX, DAY_MAX]).toEqual([60, 300]);
    const { store, assistant_quota } = setup();
    for (let index = 0; index < HOUR_MAX; index++) expect(await store.throttle('u', NOW)).toBeNull();
    expect(await store.throttle('u', NOW)).toEqual({ reason: 'quota_hour', resetsAt: at('2026-11-05T11:00:00Z') });
    expect(assistant_quota.docs.get('u:d:2026-11-05')!.count).toBe(HOUR_MAX);
    expect(assistant_quota.docs.get('u:h:2026-11-05T10')!.expiresAt).toEqual(at('2026-11-05T12:15:00Z'));
    for (let hour = 11; hour < 21; hour++) for (let index = 0; index < (DAY_MAX - HOUR_MAX) / 10; index++) await store.throttle('u', at(`2026-11-05T${hour}:00:00Z`));
    expect(assistant_quota.docs.get('u:d:2026-11-05')!.count).toBe(DAY_MAX);
    expect(await store.throttle('u', at('2026-11-05T21:00:00Z'))).toEqual({ reason: 'quota_day', resetsAt: at('2026-11-06T00:00:00Z') });
    // Le jour, compté en premier, refuse : l'heure n'est pas entamée.
    expect(assistant_quota.docs.has('u:h:2026-11-05T21')).toBe(false);
    expect(await store.throttle('u', at('2026-11-06T00:00:00Z'))).toBeNull();
    expect(await store.throttle('autre', at('2026-11-05T21:00:00Z'))).toBeNull();
  });

  it('récidive : le 5e refus hors sujet de l’heure bloque le compte une heure, rendu une seule fois', async () => {
    expect([OFFENSE_MAX, BLOCK_MS]).toEqual([5, 3_600_000]);
    const { store, assistant_quota } = setup();
    for (let index = 1; index < OFFENSE_MAX; index++) expect(await store.offend('u', NOW)).toBeNull();
    expect(await store.blocked('u', NOW)).toBeNull();
    expect(await store.offend('u', NOW)).toEqual(at('2026-11-05T11:15:00Z'));
    expect(await store.offend('u', NOW)).toBeNull();
    expect(assistant_quota.docs.get('u:b')!.expiresAt).toEqual(at('2026-11-05T11:15:00Z'));
    expect(await store.blocked('u', at('2026-11-05T11:14:59Z'))).toEqual({ reason: 'abuse', resetsAt: at('2026-11-05T11:15:00Z') });
    // Le TTL de Mongo supprime en différé : un blocage échu encore présent ne bloque plus.
    expect(await store.blocked('u', at('2026-11-05T11:15:00Z'))).toBeNull();
    expect(await store.blocked('autre', NOW)).toBeNull();
  });

  it('récidive : un blocage dont l’écriture a échoué au seuil se pose au refus suivant', async () => {
    const { store, assistant_quota } = setup();
    for (let index = 1; index < OFFENSE_MAX; index++) await store.offend('u', NOW);
    const original = assistant_quota.findOneAndUpdate;
    let down = true;
    vi.spyOn(assistant_quota, 'findOneAndUpdate').mockImplementation(async (filter, update, options) => {
      if (filter._id === 'u:b' && down) {
        down = false;
        throw new Error('mongo indisponible');
      }
      return original(filter, update, options);
    });
    await expect(store.offend('u', NOW)).rejects.toThrow('mongo indisponible');
    expect(await store.blocked('u', NOW)).toBeNull();
    expect(await store.offend('u', NOW)).toEqual(at('2026-11-05T11:15:00Z'));
    expect(await store.blocked('u', NOW)).toEqual({ reason: 'abuse', resetsAt: at('2026-11-05T11:15:00Z') });
  });

  it('récidive : deux refus concurrents au-delà du seuil, un seul blocage rendu, donc une seule alerte', async () => {
    const { store } = setup();
    for (let index = 1; index < OFFENSE_MAX; index++) await store.offend('u', NOW);
    const both = await Promise.all([store.offend('u', NOW), store.offend('u', NOW)]);
    expect(both.filter(Boolean)).toEqual([at('2026-11-05T11:15:00Z')]);
  });

  it('récidive : un blocage échu mais encore présent (TTL différé) se repose', async () => {
    const { store, assistant_quota } = setup();
    assistant_quota.docs.set('u:b', { _id: 'u:b', count: 1, expiresAt: at('2026-11-05T10:00:00Z') });
    for (let index = 1; index < OFFENSE_MAX; index++) await store.offend('u', NOW);
    expect(await store.offend('u', NOW)).toEqual(at('2026-11-05T11:15:00Z'));
    expect(await store.blocked('u', NOW)).toEqual({ reason: 'abuse', resetsAt: at('2026-11-05T11:15:00Z') });
  });

  it('récidive : les refus se comptent par heure UTC', async () => {
    const { store } = setup();
    for (let index = 1; index < OFFENSE_MAX; index++) await store.offend('u', NOW);
    expect(await store.offend('u', at('2026-11-05T11:00:00Z'))).toBeNull();
    expect(await store.blocked('u', at('2026-11-05T11:00:00Z'))).toBeNull();
  });

  it('budget : cumule le mois, alerte une seule fois au franchissement', async () => {
    const { store } = setup();
    expect(await store.spent(NOW)).toBe(0);
    expect(await store.spend(30, NOW, 40)).toBe(false);
    expect(await store.spend(15, NOW, 40)).toBe(true);
    expect(await store.spend(1, NOW, 40)).toBe(false);
    expect(await store.spent(NOW)).toBe(46);
    expect(await store.spent(at('2026-12-01T00:00:00Z'))).toBe(0);
  });

  it('tour aiguillé : un passage gratuit par capacité, pour son seul utilisateur, jusqu’à l’expiration', async () => {
    const { store, assistant_quota } = setup();
    const TURN = 't1';
    expect(await store.passTurn('u', TURN, 'score.edit', NOW)).toBe(false);
    await store.routeTurn('u', TURN, 'both', NOW);
    expect(assistant_quota.docs.get('u:t:t1')).toMatchObject({ route: 'both', passed: [], expiresAt: new Date(NOW.getTime() + TURN_TTL_MS) });
    expect(await store.passTurn('u', TURN, 'score.edit', NOW)).toBe(true);
    expect(await store.passTurn('u', TURN, 'score.edit', NOW)).toBe(false);
    expect(await store.passTurn('u', TURN, 'score.analyze', NOW)).toBe(true);
    expect(await store.passTurn('autre', TURN, 'score.analyze', NOW)).toBe(false);
    await store.routeTurn('u', 't2', 'edit', NOW);
    expect(await store.passTurn('u', 't2', 'score.edit', new Date(NOW.getTime() + TURN_TTL_MS))).toBe(false);
  });

  it('tour aiguillé : un second aiguillage du même tour ne rouvre rien', async () => {
    const { store } = setup();
    await store.routeTurn('u', 't1', 'edit', NOW);
    expect(await store.passTurn('u', 't1', 'score.edit', NOW)).toBe(true);
    await store.routeTurn('u', 't1', 'analyze', NOW);
    expect(await store.passTurn('u', 't1', 'score.edit', NOW)).toBe(false);
  });

  it('tour aiguillé : le premier refus hors sujet de l’Édition se pardonne une fois, sur un tour qui la prévoit', async () => {
    const { store } = setup();
    await store.routeTurn('u', 'e', 'edit', NOW);
    await store.routeTurn('u', 'b', 'both', NOW);
    await store.routeTurn('u', 'a', 'analyze', NOW);
    expect(await store.forgive('u', 'e', NOW)).toBe(true);
    expect(await store.forgive('u', 'e', NOW)).toBe(false);
    expect(await store.forgive('u', 'b', NOW)).toBe(true);
    expect(await store.forgive('u', 'a', NOW)).toBe(false);
    expect(await store.forgive('u', 'inconnu', NOW)).toBe(false);
    await store.routeTurn('u', 'tard', 'edit', NOW);
    expect(await store.forgive('u', 'tard', new Date(NOW.getTime() + TURN_TTL_MS))).toBe(false);
  });
});
