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
    });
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
