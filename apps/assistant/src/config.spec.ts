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
      guideThinking: 'off',
    });
  });

  it('la réflexion du guide : off par défaut (vide aussi), low sur demande, valeur inconnue nommée', () => {
    expect(readConfig(env).guideThinking).toBe('off');
    expect(readConfig({ ...env, ASSISTANT_GUIDE_THINKING: '' }).guideThinking).toBe('off');
    expect(readConfig({ ...env, ASSISTANT_GUIDE_THINKING: 'low' }).guideThinking).toBe('low');
    expect(() => readConfig({ ...env, ASSISTANT_GUIDE_THINKING: 'high' })).toThrow('configuration invalide : ASSISTANT_GUIDE_THINKING');
  });

  it('la clé de secours est facultative ; vide, elle vaut absente', () => {
    expect(readConfig(env).anthropicFallbackKey).toBeUndefined();
    expect(readConfig({ ...env, ANTHROPIC_API_KEY_2: '' }).anthropicFallbackKey).toBeUndefined();
    expect(readConfig({ ...env, ANTHROPIC_API_KEY_2: 'sk-second' }).anthropicFallbackKey).toBe('sk-second');
  });

  it('le webhook du fil Chopy est facultatif ; vide, il vaut absent ; invalide, il est nommé', () => {
    expect(readConfig(env).feedWebhook).toBeUndefined();
    expect(readConfig({ ...env, SLACK_WEBHOOK_URL_CHOPY_MESSAGES: '' }).feedWebhook).toBeUndefined();
    expect(readConfig({ ...env, SLACK_WEBHOOK_URL_CHOPY_MESSAGES: 'https://hooks.slack.com/services/fil' }).feedWebhook).toBe('https://hooks.slack.com/services/fil');
    expect(() => readConfig({ ...env, SLACK_WEBHOOK_URL_CHOPY_MESSAGES: 'pas une url' })).toThrow('configuration invalide : SLACK_WEBHOOK_URL_CHOPY_MESSAGES');
  });

  it('le secret de purge est facultatif ; vide, il vaut absent ; trop court, il est nommé sans être cité', () => {
    expect(readConfig(env).eraseSecret).toBeUndefined();
    expect(readConfig({ ...env, ASSISTANT_ERASE_SECRET: '' }).eraseSecret).toBeUndefined();
    expect(readConfig({ ...env, ASSISTANT_ERASE_SECRET: 'f'.repeat(64) }).eraseSecret).toBe('f'.repeat(64));
    const short = () => readConfig({ ...env, ASSISTANT_ERASE_SECRET: 'secret-court' });
    expect(short).toThrow('configuration invalide : ASSISTANT_ERASE_SECRET');
    expect(short).not.toThrow(/secret-court/);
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
