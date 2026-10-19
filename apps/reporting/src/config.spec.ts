import { describe, expect, it } from 'vitest';
import { envPrefix, readConfig } from './config';

const ENV = {
  MONGO_URI: 'mongodb://cluster.test',
  FACTS_DB: 'db_user',
  REPORTING_DB: 'db_reporting',
  SLACK_WEBHOOK_URL_FEED: 'https://hooks.slack.test/feed',
  SLACK_WEBHOOK_URL_ERROR: 'https://hooks.slack.test/error',
  ENV_TAG: 'PROD',
};

describe('readConfig', () => {
  it('lit la configuration', () => {
    expect(readConfig(ENV)).toEqual({
      mongoUri: ENV.MONGO_URI,
      factsDb: 'db_user',
      reportingDb: 'db_reporting',
      feedWebhook: ENV.SLACK_WEBHOOK_URL_FEED,
      alertWebhook: ENV.SLACK_WEBHOOK_URL_ERROR,
      envTag: 'PROD',
      report: null,
    });
  });

  const REPORT_ENV = {
    SLACK_WEBHOOK_URL_REPORT: 'https://hooks.slack.test/report',
    STRIPE_KEY_HUB: 'rk_live_hub',
    STRIPE_KEY_LEGACY: 'rk_test_legacy',
  };

  it('active le rapport quand ses trois variables sont posées', () => {
    expect(readConfig({ ...ENV, ...REPORT_ENV }).report).toEqual({
      webhook: REPORT_ENV.SLACK_WEBHOOK_URL_REPORT,
      stripeKeys: { hub: 'rk_live_hub', legacy: 'rk_test_legacy' },
    });
  });

  it('une variable vide vaut une variable absente', () => {
    expect(readConfig({ ...ENV, SLACK_WEBHOOK_URL_REPORT: '', STRIPE_KEY_HUB: '', STRIPE_KEY_LEGACY: '' }).report).toBeNull();
  });

  it('refuse un rapport à moitié configuré, en nommant ce qui manque', () => {
    expect(() => readConfig({ ...ENV, STRIPE_KEY_HUB: 'rk_live_hub' })).toThrow(
      'configuration invalide : SLACK_WEBHOOK_URL_REPORT, STRIPE_KEY_LEGACY',
    );
  });

  it('refuse une clé secrète à la place d’une clé restreinte', () => {
    const call = () => readConfig({ ...ENV, ...REPORT_ENV, STRIPE_KEY_LEGACY: 'sk_live_secret' });
    expect(call).toThrow('configuration invalide : STRIPE_KEY_LEGACY');
    expect(call).not.toThrow(/sk_live_secret/);
  });

  it('nomme les variables invalides sans jamais citer leur valeur', () => {
    const call = () => readConfig({ ...ENV, SLACK_WEBHOOK_URL_FEED: 'pas une url motdepasse', ENV_TAG: 'STAGING', FACTS_DB: undefined });
    expect(call).toThrow('configuration invalide : FACTS_DB, SLACK_WEBHOOK_URL_FEED, ENV_TAG');
    expect(call).not.toThrow(/motdepasse/);
  });
});

describe('envPrefix', () => {
  it('rien en prod, l’environnement entre crochets ailleurs', () => {
    expect(envPrefix('PROD')).toBe('');
    expect(envPrefix('PREPROD')).toBe('[PREPROD] ');
  });
});
