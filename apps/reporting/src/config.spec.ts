import { describe, expect, it } from 'vitest';
import { envPrefix, readConfig } from './config';

const ENV = {
  MONGO_URI: 'mongodb://cluster.test',
  FACTS_DB: 'db_user',
  REPORTING_DB: 'db_reporting',
  SLACK_WEBHOOK_URL_APP_NEWS: 'https://hooks.slack.test/app-news',
  SLACK_WEBHOOK_URL_ERROR: 'https://hooks.slack.test/error',
  ENV_TAG: 'PROD',
};

describe('readConfig', () => {
  it('lit la configuration', () => {
    expect(readConfig(ENV)).toEqual({
      mongoUri: ENV.MONGO_URI,
      factsDb: 'db_user',
      reportingDb: 'db_reporting',
      appNewsWebhook: ENV.SLACK_WEBHOOK_URL_APP_NEWS,
      alertWebhook: ENV.SLACK_WEBHOOK_URL_ERROR,
      envTag: 'PROD',
      feedStoreEvents: false,
      report: null,
    });
  });

  it('FEED_STORE_EVENTS=true ouvre le fil aux notifications store ; vide ou false, il reste fermé', () => {
    expect(readConfig({ ...ENV, FEED_STORE_EVENTS: 'true' }).feedStoreEvents).toBe(true);
    expect(readConfig({ ...ENV, FEED_STORE_EVENTS: 'false' }).feedStoreEvents).toBe(false);
    expect(readConfig({ ...ENV, FEED_STORE_EVENTS: '' }).feedStoreEvents).toBe(false);
    expect(() => readConfig({ ...ENV, FEED_STORE_EVENTS: 'oui' })).toThrow('configuration invalide : FEED_STORE_EVENTS');
  });

  const REPORT_ENV = {
    STRIPE_KEY_HUB: 'rk_live_hub',
    STRIPE_KEY_LEGACY: 'rk_test_legacy',
  };

  it('active le rapport quand ses deux clés sont posées', () => {
    expect(readConfig({ ...ENV, ...REPORT_ENV }).report).toEqual({
      stripeKeys: { hub: 'rk_live_hub', legacy: 'rk_test_legacy' },
      slack: true,
    });
  });

  it('REPORT_SLACK tranche ; absent ou vide, l’envoi part en prod et reste coupé ailleurs', () => {
    const slack = (over: Record<string, string>) => readConfig({ ...ENV, ...REPORT_ENV, ...over }).report?.slack;
    expect(slack({ REPORT_SLACK: 'false' })).toBe(false);
    expect(slack({ REPORT_SLACK: 'true', ENV_TAG: 'PREPROD' })).toBe(true);
    expect(slack({ REPORT_SLACK: '' })).toBe(true);
    expect(slack({})).toBe(true);
    expect(slack({ ENV_TAG: 'PREPROD' })).toBe(false);
    expect(slack({ ENV_TAG: 'PREPROD', REPORT_SLACK: '' })).toBe(false);
    expect(() => readConfig({ ...ENV, ...REPORT_ENV, REPORT_SLACK: 'non' })).toThrow('configuration invalide : REPORT_SLACK');
  });

  it('une variable vide vaut une variable absente', () => {
    expect(readConfig({ ...ENV, STRIPE_KEY_HUB: '', STRIPE_KEY_LEGACY: '' }).report).toBeNull();
  });

  it('refuse un rapport à moitié configuré, en nommant ce qui manque', () => {
    expect(() => readConfig({ ...ENV, STRIPE_KEY_HUB: 'rk_live_hub' })).toThrow(
      'configuration invalide : STRIPE_KEY_LEGACY',
    );
  });

  it('refuse une clé secrète à la place d’une clé restreinte', () => {
    const call = () => readConfig({ ...ENV, ...REPORT_ENV, STRIPE_KEY_LEGACY: 'sk_live_secret' });
    expect(call).toThrow('configuration invalide : STRIPE_KEY_LEGACY');
    expect(call).not.toThrow(/sk_live_secret/);
  });

  it('nomme les variables invalides sans jamais citer leur valeur', () => {
    const call = () => readConfig({ ...ENV, SLACK_WEBHOOK_URL_APP_NEWS: 'pas une url motdepasse', ENV_TAG: 'STAGING', FACTS_DB: undefined });
    expect(call).toThrow('configuration invalide : FACTS_DB, SLACK_WEBHOOK_URL_APP_NEWS, ENV_TAG');
    expect(call).not.toThrow(/motdepasse/);
  });
});

describe('envPrefix', () => {
  it('rien en prod, l’environnement entre crochets ailleurs', () => {
    expect(envPrefix('PROD')).toBe('');
    expect(envPrefix('PREPROD')).toBe('[PREPROD] ');
  });
});
