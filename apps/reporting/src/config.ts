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
  SLACK_WEBHOOK_URL_APP_NEWS: z.url(),
  SLACK_WEBHOOK_URL_ERROR: z.url(),
  ENV_TAG: z.enum(['PROD', 'PREPROD']),
  STRIPE_KEY_HUB: optional(restrictedKey),
  STRIPE_KEY_LEGACY: optional(restrictedKey),
  FEED_STORE_EVENTS: optional(z.enum(['true', 'false'])),
  REPORT_SLACK: optional(z.enum(['true', 'false'])),
});

/** Les variables du rapport du matin : toutes présentes, ou toutes absentes (rapport désactivé). */
export const REPORT_VARIABLES = ['STRIPE_KEY_HUB', 'STRIPE_KEY_LEGACY'] as const;

export interface ReportConfig {
  stripeKeys: { hub: string; legacy: string };
  /**
   * `false` : le rapport est calculé et enregistré, jamais posté. Sans
   * `REPORT_SLACK`, coupé hors prod : la préprod partage #ltm-app-news avec la
   * prod, un oubli dans la Library n'y poste rien.
   */
  slack: boolean;
}

export interface ReportingConfig {
  mongoUri: string;
  factsDb: string;
  reportingDb: string;
  /** #ltm-app-news : le fil et le rapport du matin. */
  appNewsWebhook: string;
  alertWebhook: string;
  envTag: 'PROD' | 'PREPROD';
  /**
   * Le fil annonce les `store.event` (Apple, Google). À poser en même temps que
   * `ACCOUNT_EVENTS_SINK=queue` de hub/api, qui rend `notifyAppNews` muet : sinon
   * chaque notification store est annoncée deux fois.
   */
  feedStoreEvents: boolean;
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
  const { STRIPE_KEY_HUB: hub, STRIPE_KEY_LEGACY: legacy } = vars;
  if (hub === undefined || legacy === undefined) throw invalid(missing);
  const slack = vars.REPORT_SLACK === undefined ? vars.ENV_TAG === 'PROD' : vars.REPORT_SLACK === 'true';
  return { stripeKeys: { hub, legacy }, slack };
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
    appNewsWebhook: vars.SLACK_WEBHOOK_URL_APP_NEWS,
    alertWebhook: vars.SLACK_WEBHOOK_URL_ERROR,
    envTag: vars.ENV_TAG,
    feedStoreEvents: vars.FEED_STORE_EVENTS === 'true',
    report: reportConfig(vars),
  };
}

/** Préfixe du canal partagé par la prod et la préprod, que le rapport ignore. */
export function envPrefix(envTag: ReportingConfig['envTag']): string {
  return envTag === 'PROD' ? '' : `[${envTag}] `;
}
