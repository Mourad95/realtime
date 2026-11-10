import { z } from 'zod';
import type { IdentityResult } from './identity';
import type { AssistantJournal } from './journal';

/**
 * `POST /api/assistant/feedback` : les pouces sous une réponse de Chopy. Le vote se pose sur le tour de la demande au
 * journal (`AssistantJournal.vote`), avec son heure ; `null` le retire. De quoi savoir, réponse par réponse, si Chopy
 * a contenté l'utilisateur. Le forfait n'en dépend pas, et la réponse au front non plus : une écriture ratée se trace.
 */

export const feedbackSchema = z.object({ requestId: z.uuid(), vote: z.enum(['up', 'down']).nullable() });

export type FeedbackOutcome =
  | { status: 200; body: { recorded: boolean } }
  | { status: 400 | 401 | 403 | 503; body: { error: 'invalid_body' | 'unauthenticated' | 'support_session' | 'assistant_unavailable' } };

export interface FeedbackDeps {
  identify: (cookie: string | undefined) => Promise<IdentityResult>;
  journal: Pick<AssistantJournal, 'vote'>;
  logFailure: (what: string, error: unknown) => void;
  now: () => Date;
}

export async function feedback(deps: FeedbackDeps, raw: unknown, cookie: string | undefined): Promise<FeedbackOutcome> {
  const parsed = feedbackSchema.safeParse(raw);
  if (!parsed.success) return { status: 400, body: { error: 'invalid_body' } };
  const who = await deps.identify(cookie);
  if (who.kind === 'anonymous') return { status: 401, body: { error: 'unauthenticated' } };
  if (who.kind === 'unavailable') return { status: 503, body: { error: 'assistant_unavailable' } };
  // Une session de support voit le compte d'un autre : son avis ne serait pas le sien.
  if (who.identity.support) return { status: 403, body: { error: 'support_session' } };
  const { requestId, vote } = parsed.data;
  try {
    return { status: 200, body: { recorded: await deps.journal.vote(who.identity.userId, requestId, vote, deps.now()) } };
  } catch (error) {
    deps.logFailure(`avis non noté, utilisateur ${who.identity.userId}`, error);
    return { status: 200, body: { recorded: false } };
  }
}
