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
const identitySchema = z.object({
  userId: z.string().min(1),
  plan: z.enum(['free', 'solo', 'galaxy', 'universe']),
  support: z.boolean(),
  renewsAt: z.iso.datetime().nullable(),
  email: z.string().max(254).regex(ADDRESS).nullish().catch(null),
});
export type Identity = z.infer<typeof identitySchema>;

/** Qui parle, dans une entrée du journal : l'adresse n'y passe que pour le fil, `AssistantJournal` la retire avant d'écrire. */
export const speakerOf = ({ userId, email }: Identity): { userId: string; email?: string } => (email ? { userId, email } : { userId });

/** `anonymous` : le HUB ne reconnaît pas le cookie (401). `unavailable` : il n'a pas su répondre. */
export type IdentityResult = { kind: 'user'; identity: Identity } | { kind: 'anonymous' } | { kind: 'unavailable'; detail: string };

export function identityClient(hubApiUrl: string, fetchImpl: FetchLike = fetch) {
  const url = `${hubApiUrl}/v1/assistant/identity`;
  return async (cookie: string | undefined): Promise<IdentityResult> => {
    if (!cookie) return { kind: 'anonymous' };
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
