import { DEADLINE_MS, MIN_ATTEMPT_MS, ProviderError, type Completion, type ModelClient, type ModelRequest } from './anthropic';

/** Délai avant de redonner sa chance à la clé principale : ses crédits ont pu être rechargés ou renouvelés. */
export const RECHECK_MS = 60 * 60 * 1000;

export interface FallbackOptions {
  clock?: () => number;
  /** Appelé à chaque bascule vers la clé de secours (une fois par épuisement constaté). */
  onSwitch?: () => void;
}

const outOfCredits = (error: unknown) => error instanceof ProviderError && error.outOfCredits;

/**
 * Deux clés de deux organisations Console : la principale sert tant qu'elle a des crédits. Épuisée, la même
 * demande repart sur la clé de secours avec le temps qui lui reste, et les tours suivants y vont droit pendant
 * RECHECK_MS. Toute autre erreur remonte telle quelle : la clé de secours ne couvre que les crédits.
 */
export function withFallbackKey(primary: ModelClient, secondary: ModelClient, options: FallbackOptions = {}): ModelClient {
  const clock = options.clock ?? Date.now;
  let exhaustedAt: number | null = null;

  return {
    async complete(request: ModelRequest): Promise<Completion> {
      if (exhaustedAt !== null && clock() - exhaustedAt < RECHECK_MS) return secondary.complete(request);
      const started = clock();
      try {
        const completion = await primary.complete(request);
        exhaustedAt = null;
        return completion;
      } catch (error) {
        if (!outOfCredits(error)) throw error;
        if (exhaustedAt === null) options.onSwitch?.();
        exhaustedAt = clock();
        const remaining = (request.budgetMs ?? DEADLINE_MS) - (clock() - started);
        if (remaining < MIN_ATTEMPT_MS) throw error;
        return secondary.complete({ ...request, budgetMs: remaining });
      }
    },
  };
}
