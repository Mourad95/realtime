import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

/**
 * La purge d'un compte supprimé, appelée par le HUB depuis `purgeAccount` (spec 2026-11-11-chopy-historique-conversations
 * §6) : ses conversations, pierres tombales comprises, ses lignes de journal, ses compteurs de forfait et son carnet (`notes.ts`). Le budget du
 * mois est global et l'archive ne porte pas le compte en clair (HMAC, `archive.ts`) : ni l'un ni l'autre n'est touché.
 *
 * Route réservée : nginx ne la laisse passer que depuis le réseau docker du HUB, et l'appel porte le secret partagé
 * `ASSISTANT_ERASE_SECRET` dans `x-internal-secret`. Sans secret configuré, elle est fermée (503).
 */

/** L'identifiant d'un compte du HUB (ObjectId) ; le jeu de caractères exclut tout métacaractère d'expression. */
const eraseSchema = z.strictObject({ userId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) });

export interface EraseDeps {
  secret?: string;
  conversations: { erase(userId: string): Promise<number> };
  journal: { erase(userId: string): Promise<number> };
  store: { erase(userId: string): Promise<number> };
  notes: { erase(userId: string): Promise<number> };
  logFailure: (what: string, error: unknown) => void;
}

export type EraseOutcome =
  | { status: 200; body: { removed: { conversations: number; journal: number; quota: number; notes: number } } }
  | { status: 400 | 401 | 500 | 503; body: { error: 'invalid_body' | 'unauthenticated' | 'erase_failed' | 'erase_unconfigured' } };

/** Comparaison en temps constant ; les empreintes ont la même longueur, quelle que soit celle de l'en-tête. */
function sameSecret(header: unknown, secret: string): boolean {
  if (typeof header !== 'string' || !header) return false;
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(header), digest(secret));
}

export async function eraseAccount(deps: EraseDeps, raw: unknown, header: unknown): Promise<EraseOutcome> {
  if (!deps.secret) return { status: 503, body: { error: 'erase_unconfigured' } };
  if (!sameSecret(header, deps.secret)) return { status: 401, body: { error: 'unauthenticated' } };
  const parsed = eraseSchema.safeParse(raw);
  if (!parsed.success) return { status: 400, body: { error: 'invalid_body' } };
  const { userId } = parsed.data;
  try {
    const [conversations, journal, quota, notes] = await Promise.all([
      deps.conversations.erase(userId),
      deps.journal.erase(userId),
      deps.store.erase(userId),
      deps.notes.erase(userId),
    ]);
    return { status: 200, body: { removed: { conversations, journal, quota, notes } } };
  } catch (error) {
    deps.logFailure(`purge du compte ${userId}`, error);
    return { status: 500, body: { error: 'erase_failed' } };
  }
}
