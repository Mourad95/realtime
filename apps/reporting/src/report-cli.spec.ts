import type { Db, MongoClient } from 'mongodb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dateArg, exitCodeOf, runReportCli } from './report-cli';
import { runReport } from './report/report-run';

vi.mock('./report/report-run', () => ({ runReport: vi.fn<typeof runReport>() }));

const ENV = {
  MONGO_URI: 'mongodb://cluster.test',
  FACTS_DB: 'db_user',
  REPORTING_DB: 'db_reporting',
  SLACK_WEBHOOK_URL_APP_NEWS: 'https://hooks.slack.test/app-news',
  SLACK_WEBHOOK_URL_ERROR: 'https://hooks.slack.test/error',
  ENV_TAG: 'PREPROD',
};
const REPORT_ENV = {
  ...ENV,
  STRIPE_KEY_HUB: 'rk_test_hub',
  STRIPE_KEY_LEGACY: 'rk_test_legacy',
};

function fakeClient() {
  const close = vi.fn<() => Promise<void>>(async () => {});
  const db = vi.fn<(name: string) => Db>(() => ({ collection: () => ({}) }) as unknown as Db);
  return { client: { db, close } as unknown as MongoClient, close, db };
}

describe('dateArg', () => {
  it('lit --date AAAA-MM-JJ', () => {
    expect(dateArg(['--date', '2026-10-18'])).toBe('2026-10-18');
  });

  it.each([[[]], [['--date']], [['2026-10-18']]])('%o : usage', (argv) => {
    expect(() => dateArg(argv)).toThrow('usage : report-cli --date AAAA-MM-JJ');
  });

  it('refuse un jour invalide', () => {
    expect(() => dateArg(['--date', '2026-02-30'])).toThrow('Jour invalide');
  });
});

describe('runReportCli', () => {
  beforeEach(() => {
    vi.mocked(runReport).mockReset().mockResolvedValue('already_sent');
  });

  it('rejoue le jour sur les deux bases et ferme la connexion', async () => {
    const { client, close, db } = fakeClient();
    const connect = vi.fn<() => Promise<MongoClient>>(async () => client);
    expect(await runReportCli(['--date', '2026-10-18'], REPORT_ENV, connect)).toBe('already_sent');
    expect(runReport).toHaveBeenCalledWith(expect.objectContaining({ prefix: '[PREPROD] ' }), '2026-10-18');
    expect(db.mock.calls.map(([name]) => name)).toEqual(['db_user', 'db_reporting']);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('en préprod sans REPORT_SLACK, rejoue sans envoi ; REPORT_SLACK=true le rouvre', async () => {
    const { client } = fakeClient();
    await runReportCli(['--date', '2026-10-18'], REPORT_ENV, async () => client);
    expect(runReport).toHaveBeenLastCalledWith(expect.objectContaining({ post: null }), '2026-10-18');
    await runReportCli(['--date', '2026-10-18'], { ...REPORT_ENV, REPORT_SLACK: 'true' }, async () => client);
    expect(runReport).toHaveBeenLastCalledWith(expect.objectContaining({ post: expect.any(Function) }), '2026-10-18');
  });

  it('ferme la connexion même en échec', async () => {
    vi.mocked(runReport).mockRejectedValue(new Error('Stripe injoignable'));
    const { client, close } = fakeClient();
    await expect(runReportCli(['--date', '2026-10-18'], REPORT_ENV, async () => client)).rejects.toThrow('Stripe injoignable');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('sans les variables du rapport, refuse sans se connecter', async () => {
    const connect = vi.fn<() => Promise<MongoClient>>();
    await expect(runReportCli(['--date', '2026-10-18'], ENV, connect)).rejects.toThrow('rapport désactivé');
    expect(connect).not.toHaveBeenCalled();
  });
});

describe('exitCodeOf', () => {
  it('0 et le résultat si le rapport a tourné, 1 et le message sinon', async () => {
    const log = { log: vi.fn<(message: string) => void>(), error: vi.fn<(message: string) => void>() };
    expect(await exitCodeOf(Promise.resolve('sent'), log)).toBe(0);
    expect(log.log).toHaveBeenCalledWith('rapport : sent');
    expect(await exitCodeOf(Promise.resolve('muted'), log)).toBe(0);
    expect(log.log).toHaveBeenLastCalledWith(expect.stringContaining('envoi Slack coupé par REPORT_SLACK'));
    expect(await exitCodeOf(Promise.reject(new Error('Jour invalide')), log)).toBe(1);
    expect(await exitCodeOf(Promise.reject('timeout'), log)).toBe(1);
    expect(log.error.mock.calls).toEqual([['rapport en échec : Jour invalide'], ['rapport en échec : timeout']]);
  });
});
