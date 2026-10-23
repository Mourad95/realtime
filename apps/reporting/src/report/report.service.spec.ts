import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryReportStore } from '../../test/memory-report-store';
import type { FeedAlerts } from '../feed/feed-run';
import type { ReportDeps } from './report-run';
import { runReport } from './report-run';
import { REPORT_HOUR, RETRY_MS, ReportDisabled, ReportService } from './report.service';

vi.mock('./report-run', async (importOriginal) => ({ ...(await importOriginal<typeof import('./report-run')>()), runReport: vi.fn<typeof runReport>() }));

/** 19/10/2026, heure d'été : 7 h de Paris = 05:00Z. */
const SEVEN_AM = new Date('2026-10-19T05:00:00Z');

function setup(start: Date, post: ReportDeps['post'] = vi.fn<NonNullable<ReportDeps['post']>>()) {
  vi.setSystemTime(start);
  const store = new MemoryReportStore();
  const alerts = { raise: vi.fn<FeedAlerts['raise']>(async () => {}), clear: vi.fn<FeedAlerts['clear']>() };
  const deps = { sources: {}, store, post, alerts, prefix: '', now: () => new Date() } as unknown as ReportDeps & { now: () => Date };
  const log = { error: vi.fn<(message: string) => void>(), warn: vi.fn<(message: string) => void>() };
  return { store, alerts, log, service: new ReportService(deps, log) };
}

describe('ReportService', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(runReport).mockReset().mockResolvedValue('sent');
  });
  afterEach(() => vi.useRealTimers());

  it('avant 7 h, attend 7 h pour le rapport de la veille, puis le lendemain 7 h', async () => {
    const { service } = setup(new Date('2026-10-19T03:30:00Z'));
    service.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(0);
    expect(runReport).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(90 * 60_000);
    expect(vi.mocked(runReport).mock.calls.map(([, day]) => day)).toEqual(['2026-10-18']);

    await vi.advanceTimersByTimeAsync(24 * 3600_000 - 1);
    expect(runReport).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(vi.mocked(runReport).mock.calls.map(([, day]) => day)).toEqual(['2026-10-18', '2026-10-19']);
    await service.onModuleDestroy();
  });

  it('démarré après 7 h, rattrape la veille ; un rapport déjà envoyé ne se recalcule pas', async () => {
    const { store, service } = setup(new Date(SEVEN_AM.getTime() + 3 * 3600_000));
    store.slack.set('2026-10-18', { status: 'sent' });
    service.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(0);
    expect(runReport).not.toHaveBeenCalled();
    await service.onModuleDestroy();
  });

  it('un envoi resté en cours n’est pas renvoyé : incertain, alerte', async () => {
    const { store, alerts, service } = setup(SEVEN_AM);
    store.slack.set('2026-10-18', { status: 'processing' });
    service.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.slack.get('2026-10-18')?.status).toBe('uncertain');
    expect(alerts.raise).toHaveBeenCalledWith('report:uncertain:2026-10-18', expect.any(String), expect.any(Array));
    expect(runReport).not.toHaveBeenCalled();
    await service.onModuleDestroy();
  });

  it('Slack injoignable : alerte, nouvel essai toutes les 10 min, alerte effacée au succès', async () => {
    vi.mocked(runReport).mockResolvedValueOnce('not_sent');
    const { alerts, service } = setup(SEVEN_AM);
    service.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(0);
    expect(alerts.raise).toHaveBeenCalledWith('report:failed', 'Rapport du 18/10/2026 non envoyé, nouvel essai toutes les 10 min', [
      'Slack ne reçoit pas le message',
    ]);

    await vi.advanceTimersByTimeAsync(RETRY_MS);
    expect(runReport).toHaveBeenCalledTimes(2);
    expect(alerts.clear).toHaveBeenCalledWith('report:failed');
    await service.onModuleDestroy();
  });

  it('un jour coupé (`muted`) ne se recalcule pas au démarrage', async () => {
    const { store, service } = setup(new Date(SEVEN_AM.getTime() + 3 * 3600_000), null);
    store.slack.set('2026-10-18', { status: 'muted' });
    service.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(0);
    expect(runReport).not.toHaveBeenCalled();
    await service.onModuleDestroy();
  });

  it('envoi coupé : signalé au démarrage, le rapport tourne sans nouvel essai', async () => {
    vi.mocked(runReport).mockResolvedValue('muted');
    const { alerts, log, service } = setup(SEVEN_AM, null);
    service.onApplicationBootstrap();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('sans envoi Slack'));
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    expect(runReport).toHaveBeenCalledTimes(1);
    expect(alerts.raise).not.toHaveBeenCalled();
    await service.onModuleDestroy();
  });

  it('une erreur est journalisée en entier, Slack n’en reçoit que le nom', async () => {
    vi.mocked(runReport)
      .mockRejectedValueOnce(Object.assign(new Error('connexion à cluster0.mongodb.test perdue'), { name: 'MongoNetworkError' }))
      .mockRejectedValueOnce('timeout');
    const { alerts, log, service } = setup(SEVEN_AM);
    service.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(0);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('cluster0.mongodb.test'));
    expect(alerts.raise).toHaveBeenLastCalledWith('report:failed', expect.any(String), [
      'MongoNetworkError — détail dans les journaux du conteneur',
    ]);

    await vi.advanceTimersByTimeAsync(RETRY_MS);
    expect(log.error).toHaveBeenLastCalledWith('rapport du 2026-10-18 en échec : timeout');
    expect(alerts.raise).toHaveBeenLastCalledWith('report:failed', expect.any(String), ['Error — détail dans les journaux du conteneur']);
    await service.onModuleDestroy();
  });

  it('à l’arrêt, plus aucun passage n’est programmé', async () => {
    const { service } = setup(new Date('2026-10-19T03:30:00Z'));
    service.onApplicationBootstrap();
    await service.onModuleDestroy();
    await vi.advanceTimersByTimeAsync(24 * 3600_000);
    expect(runReport).not.toHaveBeenCalled();
    expect(REPORT_HOUR).toBe(7);
  });
});

describe('ReportDisabled', () => {
  it('signale au démarrage que le rapport ne tourne pas', () => {
    const warn = vi.fn<(message: string) => void>();
    new ReportDisabled({ warn }).onApplicationBootstrap();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('rapport du matin désactivé'));
  });
});
