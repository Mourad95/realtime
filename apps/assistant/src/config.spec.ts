import { describe, expect, it } from 'vitest';
import { DEFAULT_PORT, MODEL, readConfig } from './config';

const env = {
  MONGO_URI: 'mongodb://secret@host/db',
  ASSISTANT_DB: 'assistant',
  HUB_API_URL: 'http://localhost:1338/api/',
  ANTHROPIC_API_KEY: 'sk-secret',
  ASSISTANT_MONTHLY_BUDGET_USD: '50',
  SLACK_WEBHOOK_URL_ERROR: 'https://hooks.slack.com/services/secret',
  ENV_TAG: 'PREPROD',
};

describe('readConfig', () => {
  it('lit la configuration, modèle et port par défaut, URL du HUB sans barre finale', () => {
    expect(readConfig(env)).toEqual({
      mongoUri: env.MONGO_URI,
      db: 'assistant',
      hubApiUrl: 'http://localhost:1338/api',
      anthropicKey: 'sk-secret',
      model: MODEL,
      monthlyBudgetUsd: 50,
      alertWebhook: env.SLACK_WEBHOOK_URL_ERROR,
      envTag: 'PREPROD',
      port: DEFAULT_PORT,
    });
  });

  it('la clé de secours est facultative ; vide, elle vaut absente', () => {
    expect(readConfig(env).anthropicFallbackKey).toBeUndefined();
    expect(readConfig({ ...env, ANTHROPIC_API_KEY_2: '' }).anthropicFallbackKey).toBeUndefined();
    expect(readConfig({ ...env, ANTHROPIC_API_KEY_2: 'sk-second' }).anthropicFallbackKey).toBe('sk-second');
  });

  it('un port posé remplace le défaut ; une valeur vide vaut absente', () => {
    expect(readConfig({ ...env, PORT: '4000' }).port).toBe(4000);
    expect(readConfig({ ...env, PORT: '' }).port).toBe(DEFAULT_PORT);
  });

  it('nomme les variables invalides sans jamais citer une valeur', () => {
    const run = () => readConfig({ ...env, ANTHROPIC_API_KEY: undefined, ASSISTANT_MONTHLY_BUDGET_USD: '-1', ENV_TAG: 'PROD' });
    expect(run).toThrow('configuration invalide : ANTHROPIC_API_KEY, ASSISTANT_MONTHLY_BUDGET_USD');
    expect(run).not.toThrow(/secret/);
  });
});
