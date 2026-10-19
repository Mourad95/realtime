import { z } from 'zod';

const envSchema = z.object({
  MONGO_URI: z.string().min(1),
  FACTS_DB: z.string().min(1),
  REPORTING_DB: z.string().min(1),
  SLACK_WEBHOOK_URL_FEED: z.url(),
  SLACK_WEBHOOK_URL_ERROR: z.url(),
  ENV_TAG: z.enum(['PROD', 'PREPROD']),
});

export interface ReportingConfig {
  mongoUri: string;
  factsDb: string;
  reportingDb: string;
  feedWebhook: string;
  alertWebhook: string;
  envTag: 'PROD' | 'PREPROD';
}

/**
 * Lève si une variable manque ou est invalide. Le message ne nomme que les
 * variables : leurs valeurs portent des identifiants (URI Mongo, webhooks).
 */
export function readConfig(env: Record<string, string | undefined>): ReportingConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map((issue) => issue.path.join('.')))];
    throw new Error(`configuration invalide : ${names.join(', ')}`);
  }
  const vars = parsed.data;
  return {
    mongoUri: vars.MONGO_URI,
    factsDb: vars.FACTS_DB,
    reportingDb: vars.REPORTING_DB,
    feedWebhook: vars.SLACK_WEBHOOK_URL_FEED,
    alertWebhook: vars.SLACK_WEBHOOK_URL_ERROR,
    envTag: vars.ENV_TAG,
  };
}

/** Préfixe du canal partagé par la prod et la préprod, que le rapport ignore. */
export function envPrefix(envTag: ReportingConfig['envTag']): string {
  return envTag === 'PROD' ? '' : `[${envTag}] `;
}
