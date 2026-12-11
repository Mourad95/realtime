import { z } from 'zod';
import type { FetchLike } from './anthropic';

/**
 * Qui parle, demandé au HUB à chaque tour (ADR-0045) : `GET
 * /api/v1/assistant/identity` (hub/api `api/controllers/assistant/identity.js`)
 * avec le cookie du navigateur, relayé tel quel. L'assistant ne vérifie aucun
 * jeton et ne reçoit jamais `JWT_SECRET`.
 */

/** Avec `DEADLINE_MS` du modèle : 33 s au plus au premier tour, 55 s au plus avec `WRITE_DEADLINE_MS`, sous les 60 s du navigateur (`hub/front` `chopyClient.ts`, `CHOPY_TIMEOUT_MS`). */
export const IDENTITY_TIMEOUT_MS = 3_000;

/**
 * La forme d'une adresse, sans plus : partie locale et domaine non vides, domaine à point, ni espace, ni `@` en double, ni
 * caractère de contrôle. Le HUB valide l'adresse à l'inscription (`isEmail` de validator 13.15, `require_tld`, partie
 * locale UTF-8 ; `hub/api` `api/models/User.js`) ; `z.email()` refusait des comptes qu'il accepte (`jean/dupont@`,
 * `müller@`, domaine `xn--…`). Les caractères invisibles ou trompeurs qu'il accepte aussi (U+200C, U+202E, U+3164…) restent
 * dans l'adresse : `feed.ts` les rend visibles.
 */
const ADDRESS = /^[^\s@\p{Cc}]+@[^\s@\p{Cc}]+\.[^\s@\p{Cc}]+$/u;

/**
 * `renewsAt` : la prochaine recharge des crédits de transcription, où le quota de Chopy repart ; nul sans abonnement qui
 * recharge. `email` : l'adresse du compte, pour le fil Slack seul (`feed.ts`) ; facultative, un HUB d'avant le
 * 2026-11-12 ne la rend pas, et une valeur qui n'en a pas la forme (`ADDRESS`) devient nulle : le fil ne bloque jamais une
 * demande. 254 unités UTF-16 au plus : un garde-fou de longueur, pas la borne de la RFC 5321, qui compte des octets.
 */
const GUIDE_PLANS = ['free', 'solo', 'galaxy', 'universe', 'pianogo'] as const;

/** `on_hold` : prélèvement en échec (Stripe past_due/unpaid, nouvel essai Apple/Google) ; l'abonné garde son plan. Valeur inconnue → absente. */
const ACCOUNT_STATUSES = ['active', 'trialing', 'grace', 'paused', 'on_hold'] as const;

/** Le compte vu par le guide (spec 2026-11-18-chopy-guide-hub) : le forfait réel, la période, le payeur. Jamais d'e-mail ni d'identifiant. */
const guideAccountSchema = z.object({
  plan: z.enum(GUIDE_PLANS),
  status: z.enum(ACCOUNT_STATUSES).nullable().catch(null),
  interval: z.enum(['month', 'half_year', 'year']).nullable(),
  billedBy: z.enum(['stripe', 'apple', 'google', 'other']).nullable(),
  soloApp: z.string().max(40).nullable(),
  cancelScheduled: z.boolean(),
  periodEnd: z.iso.datetime().nullable(),
  pauseEligible: z.boolean(),
});
export type GuideAccount = z.infer<typeof guideAccountSchema>;

const guideCreditsSchema = z.object({
  // Sommes brutes des compteurs côté HUB (`readCredits.ts` `walletIn`, `hubCredits.ts` `spendableFor`), sans plancher :
  // un compteur négatif ne doit pas effacer le refus typé.
  wallet: z.number().int(),
  here: z.number().int().nullable(),
  refusal: z.enum(['SUBSCRIPTION_PAUSED', 'PLAN_NOT_COVERING_APP', 'INSUFFICIENT_CREDITS']).nullable(),
});
export type GuideCredits = z.infer<typeof guideCreditsSchema>;

const conversionSchema = z.object({
  id: z.string().min(1).max(80),
  app: z.string().max(40),
  status: z.string().max(40),
  // Jamais montré au modèle ; le HUB le rend vide sur une date illisible (`conversionDigest.ts` `isoOf`).
  createdAt: z.string().max(40).optional().catch(undefined),
  requestedMode: z.enum(['solo', 'extraction']).optional(),
  probe: z
    .object({ verdict: z.string().max(40), appliedMode: z.enum(['solo', 'extraction']), modeChanged: z.boolean(), arrangement: z.boolean() })
    .optional()
    .catch(undefined),
  stopped: z.boolean(),
  notes: z.number().int().min(0).optional().catch(undefined),
  failureCode: z.string().max(60).optional().catch(undefined),
});
export type ConversionDigest = z.infer<typeof conversionSchema>;

/**
 * La campagne que la popup montre à ce compte côté transcription (`hub/api` `guidePromotionOf`) : le code public et
 * les offres d'une remise, rien d'autre pour une carte cadeau. Le code va dans le prompt : lettres, chiffres, `-` et `_`.
 */
const promotionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('discount'), code: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/), plans: z.array(z.string().regex(/^[a-z_]{1,20}$/)).max(10) }),
  z.object({ kind: z.literal('gift') }),
]);
export type GuidePromotion = z.infer<typeof promotionSchema>;

export type GuideBlock = {
  account: GuideAccount | 'unknown';
  credits: GuideCredits | 'unknown';
  lastConversion: ConversionDigest | null | 'unknown';
  promotion: GuidePromotion | null | 'unknown';
};
export const UNKNOWN_GUIDE: GuideBlock = { account: 'unknown', credits: 'unknown', lastConversion: 'unknown', promotion: 'unknown' };

/** Chaque morceau se lit seul : un morceau illisible devient `unknown`, jamais un échec du tour. */
const guideSchema = z.object({
  account: guideAccountSchema.catch('unknown' as never),
  credits: guideCreditsSchema.catch('unknown' as never),
  lastConversion: conversionSchema.nullable().catch('unknown' as never),
  // Absent d'un HUB d'avant la promotion : `unknown`, jamais « aucune campagne ».
  promotion: promotionSchema.nullable().catch('unknown' as never),
});

const identitySchema = z.object({
  userId: z.string().min(1),
  plan: z.enum(['free', 'solo', 'galaxy', 'universe']),
  support: z.boolean(),
  renewsAt: z.iso.datetime().nullable(),
  email: z.string().max(254).regex(ADDRESS).nullish().catch(null),
  guide: guideSchema.optional().catch(undefined),
});
export type Identity = z.infer<typeof identitySchema>;

/** Le bloc du guide d'une identité : tout `unknown` quand le HUB n'en a pas rendu (HUB d'avant le guide, bloc invalide). */
export const guideOf = ({ guide }: Identity): GuideBlock => guide ?? UNKNOWN_GUIDE;

/** Qui parle, dans une entrée du journal : l'adresse n'y passe que pour le fil, `AssistantJournal` la retire avant d'écrire. */
export const speakerOf = ({ userId, email }: Identity): { userId: string; email?: string } => (email ? { userId, email } : { userId });

/** `anonymous` : le HUB ne reconnaît pas le cookie (401). `unavailable` : il n'a pas su répondre. */
export type IdentityResult = { kind: 'user'; identity: Identity } | { kind: 'anonymous' } | { kind: 'unavailable'; detail: string };

/** `for: 'guide'` demande le bloc du guide ; `app` : la clé de l'app ouverte, pour le crédit « ici ». */
export interface IdentityOptions {
  for?: 'guide';
  app?: string;
}

const APP_KEY = /^[a-z0-9-]{1,32}$/;

function guideQuery({ for: target, app }: IdentityOptions): string {
  if (target !== 'guide') return '';
  return app && APP_KEY.test(app) ? `?for=guide&app=${app}` : '?for=guide';
}

export function identityClient(hubApiUrl: string, fetchImpl: FetchLike = fetch) {
  const base = `${hubApiUrl}/v1/assistant/identity`;
  return async (cookie: string | undefined, options: IdentityOptions = {}): Promise<IdentityResult> => {
    if (!cookie) return { kind: 'anonymous' };
    const url = `${base}${guideQuery(options)}`;
    let response: Response;
    try {
      response = await fetchImpl(url, { method: 'GET', headers: { cookie, accept: 'application/json' }, signal: AbortSignal.timeout(IDENTITY_TIMEOUT_MS) });
    } catch (error) {
      return { kind: 'unavailable', detail: error instanceof Error ? error.name : 'Error' };
    }
    // 401 seul : hub/api ne rend que 401 ou 500 sur cette route. Un 403 vient d'un intermédiaire (nginx, WAF), pas du HUB : ce n'est pas un visiteur anonyme.
    if (response.status === 401) return { kind: 'anonymous' };
    if (!response.ok) return { kind: 'unavailable', detail: `HTTP ${response.status}` };
    const parsed = identitySchema.safeParse(await response.json().catch(() => null));
    return parsed.success ? { kind: 'user', identity: parsed.data } : { kind: 'unavailable', detail: 'réponse illisible' };
  };
}
