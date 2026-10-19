/**
 * Garde du sujet d'un fait, la même que celle du worker hub/mailing
 * (`hub/mailing`, `src/mailing/account-event-effects.ts` § `applyAccountEffect`,
 * `marketing-exclusion.ts`) : un compte supprimé
 * (`purgeAccount`) ou exclu n'apparaît pas dans le fil.
 */
export interface SubjectUser {
  email?: unknown;
  marketingExcluded?: unknown;
}

export type SubjectDecision = { kind: 'post'; email: string } | { kind: 'skip'; reason: 'user_not_found' | 'marketing_excluded' };

/** Adresses synthétiques des comptes MuseHub, non délivrables. */
export const SYNTHETIC_USER_EMAIL_SUFFIX = '@users.latouchemusicale.com';

export function subjectDecision(user: SubjectUser | null): SubjectDecision {
  const email = typeof user?.email === 'string' ? user.email.trim().toLowerCase() : '';
  if (!email) return { kind: 'skip', reason: 'user_not_found' };
  if (user?.marketingExcluded === true || email.endsWith(SYNTHETIC_USER_EMAIL_SUFFIX)) {
    return { kind: 'skip', reason: 'marketing_excluded' };
  }
  return { kind: 'post', email };
}
