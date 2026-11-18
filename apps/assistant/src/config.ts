import { z } from 'zod';

const blankToUndefined = (value: unknown) => (value === '' ? undefined : value);
const optional = <T extends z.ZodType>(schema: T) => z.preprocess(blankToUndefined, schema.optional());

/** Modèle retenu au banc du 2026-11-05 (spec Chopy §8, PR front 2157) ; en changer passe par le banc et `PRICES`. */
export const MODEL = 'claude-haiku-5-5';

const envSchema = z.object({
  MONGO_URI: z.string().min(1),
  ASSISTANT_DB: z.string().min(1),
  /** Inclut déjà `/api`, comme `configApp.API_URL` du front. */
  HUB_API_URL: z.url(),
  ANTHROPIC_API_KEY: z.string().min(1),
  /** Clé d'une seconde organisation Console, servie quand les crédits de la première sont épuisés (`fallback.ts`). */
  ANTHROPIC_API_KEY_2: optional(z.string().min(1)),
  ASSISTANT_MONTHLY_BUDGET_USD: z.coerce.number().positive(),
  SLACK_WEBHOOK_URL_ERROR: z.url(),
  /** Webhook du canal #chopy-messages : chaque tour y est posté (`feed.ts`). Absent, le fil est coupé. */
  SLACK_WEBHOOK_URL_CHOPY_MESSAGES: optional(z.url()),
  /** Secret partagé avec le HUB pour la purge d'un compte supprimé (`erase.ts`), 32 caractères au moins. Absent, la route est fermée. */
  ASSISTANT_ERASE_SECRET: optional(z.string().min(32)),
  /** Réflexion du guide Chopy : `off` (défaut) ou `low` (adaptative, effort bas, résumé jamais renvoyé au front). */
  ASSISTANT_GUIDE_THINKING: z.preprocess(blankToUndefined, z.enum(['off', 'low']).default('off')),
  ENV_TAG: z.enum(['PROD', 'PREPROD']),
  PORT: optional(z.coerce.number().int().positive()),
});

export interface AssistantConfig {
  mongoUri: string;
  db: string;
  hubApiUrl: string;
  anthropicKey: string;
  anthropicFallbackKey?: string;
  model: string;
  monthlyBudgetUsd: number;
  alertWebhook: string;
  feedWebhook?: string;
  eraseSecret?: string;
  envTag: 'PROD' | 'PREPROD';
  port: number;
  guideThinking: 'off' | 'low';
}

/** Port par défaut, après realtime (1340) et reporting (sans HTTP). */
export const DEFAULT_PORT = 1341;

/**
 * Lève si une variable manque ou est invalide. Le message ne nomme que les
 * variables : leurs valeurs portent des identifiants (URI Mongo, clé, webhook).
 */
export function readConfig(env: Record<string, string | undefined>): AssistantConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) throw new Error(`configuration invalide : ${[...new Set(parsed.error.issues.map((issue) => issue.path.join('.')))].join(', ')}`);
  const vars = parsed.data;
  return {
    mongoUri: vars.MONGO_URI,
    db: vars.ASSISTANT_DB,
    hubApiUrl: vars.HUB_API_URL.replace(/\/+$/, ''),
    anthropicKey: vars.ANTHROPIC_API_KEY,
    anthropicFallbackKey: vars.ANTHROPIC_API_KEY_2,
    model: MODEL,
    monthlyBudgetUsd: vars.ASSISTANT_MONTHLY_BUDGET_USD,
    alertWebhook: vars.SLACK_WEBHOOK_URL_ERROR,
    feedWebhook: vars.SLACK_WEBHOOK_URL_CHOPY_MESSAGES,
    eraseSecret: vars.ASSISTANT_ERASE_SECRET,
    envTag: vars.ENV_TAG,
    port: vars.PORT ?? DEFAULT_PORT,
    guideThinking: vars.ASSISTANT_GUIDE_THINKING,
  };
}
