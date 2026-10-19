import { z } from 'zod';

const blankToUndefined = (value: unknown) => (value === '' ? undefined : value);
const optional = <T extends z.ZodType>(schema: T) => z.preprocess(blankToUndefined, schema.optional());
// Clé restreinte, jamais la clé secrète du compte (docs.stripe.com/keys/restricted-api-keys,
// « Une RAK commence par `rk_live_` ou `rk_test_` », lu le 2026-10-19).
const restrictedKey = z.string().regex(/^rk_(live|test)_/);

const envSchema = z.object({
  MONGO_URI: z.string().min(1),
  FACTS_DB: z.string().min(1),
  REPORTING_DB: z.string().min(1),
  SLACK_WEBHOOK_URL_FEED: z.url(),
  SLACK_WEBHOOK_URL_ERROR: z.url(),
  ENV_TAG: z.enum(['PROD', 'PREPROD']),
  SLACK_WEBHOOK_URL_REPORT: optional(z.url()),
  STRIPE_KEY_HUB: optional(restrictedKey),
  STRIPE_KEY_LEGACY: optional(restrictedKey),
});

/** Les variables du rapport du matin : toutes présentes, ou toutes absentes (rapport désactivé). */
export const REPORT_VARIABLES = ['SLACK_WEBHOOK_URL_REPORT', 'STRIPE_KEY_HUB', 'STRIPE_KEY_LEGACY'] as const;

export interface ReportConfig {
  webhook: string;
  stripeKeys: { hub: string; legacy: string };
}

export interface ReportingConfig {
  mongoUri: string;
  factsDb: string;
  reportingDb: string;
  feedWebhook: string;
  alertWebhook: string;
  envTag: 'PROD' | 'PREPROD';
  /** `null` : rapport désactivé, le fil tourne seul. */
  report: ReportConfig | null;
}

type Env = z.infer<typeof envSchema>;

const invalid = (names: readonly string[]) => new Error(`configuration invalide : ${names.join(', ')}`);

/**
 * Le rapport est facultatif pour que le fil se déploie sans attendre les clés
 * Stripe ; une configuration à moitié posée est en revanche une erreur.
 */
function reportConfig(vars: Env): ReportConfig | null {
  const missing = REPORT_VARIABLES.filter((name) => vars[name] === undefined);
  if (missing.length === REPORT_VARIABLES.length) return null;
  const { SLACK_WEBHOOK_URL_REPORT: webhook, STRIPE_KEY_HUB: hub, STRIPE_KEY_LEGACY: legacy } = vars;
  if (webhook === undefined || hub === undefined || legacy === undefined) throw invalid(missing);
  return { webhook, stripeKeys: { hub, legacy } };
}

/**
 * Lève si une variable manque ou est invalide. Le message ne nomme que les
 * variables : leurs valeurs portent des identifiants (URI Mongo, webhooks, clés).
 */
export function readConfig(env: Record<string, string | undefined>): ReportingConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) throw invalid([...new Set(parsed.error.issues.map((issue) => issue.path.join('.')))]);
  const vars = parsed.data;
  return {
    mongoUri: vars.MONGO_URI,
    factsDb: vars.FACTS_DB,
    reportingDb: vars.REPORTING_DB,
    feedWebhook: vars.SLACK_WEBHOOK_URL_FEED,
    alertWebhook: vars.SLACK_WEBHOOK_URL_ERROR,
    envTag: vars.ENV_TAG,
    report: reportConfig(vars),
  };
}

/** Préfixe du canal partagé par la prod et la préprod, que le rapport ignore. */
export function envPrefix(envTag: ReportingConfig['envTag']): string {
  return envTag === 'PROD' ? '' : `[${envTag}] `;
}
