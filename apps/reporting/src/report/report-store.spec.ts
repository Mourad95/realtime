import type { Db } from 'mongodb';
import { describe, expect, it, vi } from 'vitest';
import { aggregate } from './aggregate';
import { MongoReportStore } from './report-store';

const NOW = new Date('2026-10-19T05:00:00Z');

function setup(found: unknown = null, modifiedCount = 1) {
  const reports = {
    findOne: vi.fn<(filter: unknown, options?: unknown) => Promise<unknown>>(async () => found),
    updateOne: vi.fn<(filter: unknown, update: unknown, options?: unknown) => Promise<{ modifiedCount: number }>>(async () => ({ modifiedCount })),
  };
  const collection = vi.fn<(name: string) => typeof reports>(() => reports);
  const store = new MongoReportStore({ collection } as unknown as Db, () => NOW);
  return { store, reports, collection };
}

describe('MongoReportStore', () => {
  it('enregistre le rapport sous son jour, sans toucher à son envoi', async () => {
    const { store, reports, collection } = setup();
    const report = { day: '2026-10-18', aggregate: aggregate([]), unattributed: ['txn_1'], ecbRates: true };
    await store.save(report);
    expect(collection).toHaveBeenCalledWith('daily_reports');
    expect(reports.updateOne).toHaveBeenCalledWith(
      { _id: '2026-10-18' },
      { $set: { aggregate: report.aggregate, unattributed: ['txn_1'], ecbRates: true, computedAt: NOW } },
      { upsert: true },
    );
  });

  it('lit le statut d’envoi, null s’il n’y en a pas', async () => {
    expect(await setup({ slack: { status: 'sent' } }).store.sendStatus('2026-10-18')).toBe('sent');
    expect(await setup({}).store.sendStatus('2026-10-18')).toBeNull();
    expect(await setup(null).store.sendStatus('2026-10-18')).toBeNull();
  });

  it('réserve l’envoi d’un jour jamais tenté ou coupé', async () => {
    const { store, reports } = setup();
    expect(await store.claimSend('2026-10-18')).toBe(true);
    expect(reports.updateOne).toHaveBeenCalledWith(
      { _id: '2026-10-18', $or: [{ slack: { $exists: false } }, { 'slack.status': 'muted' }] },
      { $set: { slack: { status: 'processing', at: NOW } } },
    );
    expect(await setup(null, 0).store.claimSend('2026-10-18')).toBe(false);
  });

  it('règle `muted` en une écriture, seulement un jour jamais tenté', async () => {
    const { store, reports } = setup();
    expect(await store.muteSend('2026-10-18')).toBe(true);
    expect(reports.updateOne).toHaveBeenCalledWith(
      { _id: '2026-10-18', slack: { $exists: false } },
      { $set: { slack: { status: 'muted', at: NOW } } },
    );
    expect(await setup(null, 0).store.muteSend('2026-10-18')).toBe(false);
  });

  it('règle et rend un envoi', async () => {
    const { store, reports } = setup();
    await store.settleSend('2026-10-18', 'sent');
    await store.settleSend('2026-10-18', 'uncertain', 'HTTP 500');
    await store.releaseSend('2026-10-18');
    expect(reports.updateOne.mock.calls).toEqual([
      [{ _id: '2026-10-18' }, { $set: { slack: { status: 'sent', at: NOW } } }],
      [{ _id: '2026-10-18' }, { $set: { slack: { status: 'uncertain', at: NOW, detail: 'HTTP 500' } } }],
      [{ _id: '2026-10-18', 'slack.status': 'processing' }, { $unset: { slack: '' } }],
    ]);
  });

  it('relit les agrégats des jours demandés, triés par jour', async () => {
    const agg = aggregate([]);
    const toArray = vi.fn<() => Promise<{ _id: string; aggregate: typeof agg }[]>>(async () => [{ _id: '2026-10-11', aggregate: agg }]);
    const sort = vi.fn<(order: unknown) => { toArray: typeof toArray }>(() => ({ toArray }));
    const find = vi.fn<(filter: unknown, options?: unknown) => { sort: typeof sort }>(() => ({ sort }));
    const store = new MongoReportStore({ collection: () => ({ find }) } as unknown as Db, () => NOW);
    expect(await store.history(['2026-10-11', '2026-10-12'])).toEqual([{ day: '2026-10-11', aggregate: agg }]);
    expect(find).toHaveBeenCalledWith({ _id: { $in: ['2026-10-11', '2026-10-12'] } }, { projection: { aggregate: 1 } });
    expect(sort).toHaveBeenCalledWith({ _id: 1 });
  });
});
