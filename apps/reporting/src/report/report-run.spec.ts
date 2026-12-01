import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryReportStore } from '../../test/memory-report-store';
import type { FeedAlerts } from '../feed/feed-run';
import type { PostOutcome } from '../slack/slack-webhook';
import { aggregate } from './aggregate';
import { computeDayReport, type DayReport, type ReportSources } from './day-report';
import { renderReport } from './render';
import { dateLabel, reportMessage, runReport, type ReportDeps } from './report-run';

vi.mock('./day-report', () => ({ computeDayReport: vi.fn<typeof computeDayReport>() }));

const DAY = '2026-10-18';
const report = (over: Partial<DayReport> = {}): DayReport => ({ day: DAY, aggregate: aggregate([]), unattributed: [], ecbRates: true, ...over });

function setup(outcome: PostOutcome = { kind: 'sent' }) {
  const store = new MemoryReportStore();
  const alerts = { raise: vi.fn<FeedAlerts['raise']>(async () => {}), clear: vi.fn<FeedAlerts['clear']>() };
  const post = vi.fn<NonNullable<ReportDeps['post']>>(async () => outcome);
  const deps: ReportDeps = { sources: {} as ReportSources, store, post, alerts, prefix: '' };
  return { store, alerts, post, deps };
}

describe('reportMessage', () => {
  it('poste le Block Kit du rendu, `text` en repli de notification', () => {
    const { blocks } = renderReport(aggregate([]), { day: DAY });
    expect(dateLabel(DAY)).toBe('18/10/2026');
    expect(reportMessage(report(), '')).toEqual({ text: 'Rapport du 18/10/2026', blocks });
  });

  it('signale la préprod en tête des blocs', () => {
    const message = reportMessage(report(), '[PREPROD] ');
    expect(message.text).toBe('[PREPROD] Rapport du 18/10/2026');
    expect(JSON.stringify(message.blocks?.[0])).toContain('[PREPROD]');
  });
});

describe('runReport', () => {
  beforeEach(() => {
    vi.mocked(computeDayReport).mockResolvedValue(report());
  });

  it('enregistre le rapport, l’envoie une fois et le note envoyé', async () => {
    const { store, alerts, post, deps } = setup();
    expect(await runReport(deps, DAY)).toBe('sent');
    expect(store.reports.get(DAY)).toEqual(report());
    expect(store.slack.get(DAY)).toEqual({ status: 'sent' });
    expect(alerts.clear).toHaveBeenCalledWith('report:ecb');

    expect(await runReport(deps, DAY)).toBe('already_sent');
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('historique illisible : lève sans réserver l’envoi, le nouvel essai poste', async () => {
    const { store, post, deps } = setup();
    vi.spyOn(store, 'history').mockRejectedValueOnce(new Error('délai Mongo'));
    await expect(runReport(deps, DAY)).rejects.toThrow('délai Mongo');
    expect(store.slack.has(DAY)).toBe(false);
    expect(post).not.toHaveBeenCalled();

    expect(await runReport(deps, DAY)).toBe('sent');
  });

  it('envoi coupé : enregistré, alerté et noté `muted`, posté une fois rouvert', async () => {
    vi.mocked(computeDayReport).mockResolvedValue(report({ unattributed: ['txn_1'] }));
    const { store, alerts, post, deps } = setup();
    const muted = { ...deps, post: null };
    expect(await runReport(muted, DAY)).toBe('muted');
    expect(await runReport(muted, DAY)).toBe('muted');
    expect(store.reports.get(DAY)).toEqual(report({ unattributed: ['txn_1'] }));
    expect(store.slack.get(DAY)).toEqual({ status: 'muted' });
    expect(post).not.toHaveBeenCalled();
    expect(await runReport(deps, DAY)).toBe('sent');
    expect(await runReport(muted, DAY)).toBe('already_sent');
    expect(post).toHaveBeenCalledTimes(1);
    expect(alerts.raise).toHaveBeenCalledWith('report:unattributed:2026-10-18', expect.any(String), ['txn_1']);
  });

  it('rien de parti : la réservation est rendue pour un nouvel essai', async () => {
    const { store, deps } = setup({ kind: 'not_sent', detail: 'HTTP 503' });
    expect(await runReport(deps, DAY)).toBe('not_sent');
    expect(store.slack.has(DAY)).toBe(false);
  });

  it.each([
    [{ kind: 'rejected', detail: 'HTTP 400 invalid_blocks' }, 'rejected', 'failed', 'report:rejected:2026-10-18'],
    [{ kind: 'unknown', detail: 'délai dépassé' }, 'uncertain', 'uncertain', 'report:uncertain:2026-10-18'],
  ] as const)('%o : jamais renvoyé, alerte', async (outcome, result, status, key) => {
    const { store, alerts, deps } = setup(outcome);
    expect(await runReport(deps, DAY)).toBe(result);
    expect(store.slack.get(DAY)).toEqual({ status, detail: outcome.detail });
    expect(alerts.raise).toHaveBeenCalledWith(key, expect.stringContaining('18/10/2026'), [outcome.detail]);
  });

  it('poste avec les 13 jours précédents enregistrés : même jour J-7 en tête et graphique', async () => {
    const { store, post, deps } = setup();
    const past = (day: string) => ({ ...report(), day });
    for (const day of ['2026-10-04', '2026-10-05', '2026-10-11', '2026-10-17']) await store.save(past(day));
    await runReport(deps, DAY);
    const blocks = JSON.stringify(post.mock.calls[0][0].blocks);
    expect(blocks).toContain('(dim. 11/10 : 0)');
    expect(blocks).toContain('"categories":["05/10","11/10","17/10","18/10"]');
  });

  it('alerte sur les lignes non rattachées (20 au plus) et les taux BCE absents', async () => {
    const ids = Array.from({ length: 25 }, (_, i) => `txn_${i}`);
    vi.mocked(computeDayReport).mockResolvedValue(report({ unattributed: ids, ecbRates: false }));
    const { alerts, deps } = setup();
    await runReport(deps, DAY);
    expect(alerts.raise).toHaveBeenCalledWith('report:unattributed:2026-10-18', expect.stringContaining('25 ligne(s)'), ids.slice(0, 20));
    expect(alerts.raise).toHaveBeenCalledWith('report:ecb', expect.stringContaining('taux BCE'));
    expect(alerts.clear).not.toHaveBeenCalled();
  });
});
