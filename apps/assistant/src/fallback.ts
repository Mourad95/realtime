import { DEADLINE_MS, MIN_ATTEMPT_MS, ProviderError, type Completion, type ModelClient, type ModelRequest } from './anthropic';

/** Délai avant de redonner sa chance à la clé principale : ses crédits ont pu être rechargés ou renouvelés. */
export const RECHECK_MS = 60 * 60 * 1000;

export interface FallbackOptions {
  /** Horloge monotone par défaut (`performance.now`) : un réglage de l'heure système ne déplace ni RECHECK_MS ni le budget. */
  clock?: () => number;
  /** Appelé à chaque bascule vers la clé de secours (une fois par épuisement constaté). */
  onSwitch?: () => void;
  /** Appelé quand la clé de secours est refusée à son tour : plus aucune clé ne répond (une fois par épuisement). */
  onExhausted?: () => void;
}

const outOfCredits = (error: unknown) => error instanceof ProviderError && error.outOfCredits;

/**
 * Deux clés de deux organisations Console : la principale sert tant qu'elle a des crédits. Épuisée, la même
 * demande repart sur la clé de secours avec le temps qui lui reste, et les tours suivants y vont droit pendant
 * RECHECK_MS. Les deux à sec, chaque demande retente la principale puis la secours : la première rechargée
 * répond. Toute autre erreur remonte telle quelle : la clé de secours ne couvre que la facturation. Une réponse
 * de la clé de secours porte `fallbackKey`, dont le service tire la part du coût qui lui revient.
 */
export function withFallbackKey(primary: ModelClient, secondary: ModelClient, options: FallbackOptions = {}): ModelClient {
  const clock = options.clock ?? (() => performance.now());
  let exhaustedAt: number | null = null;
  let bothOut = false;

  async function viaSecondary(request: ModelRequest): Promise<Completion> {
    try {
      const completion = await secondary.complete(request);
      bothOut = false;
      return { ...completion, fallbackKey: true };
    } catch (error) {
      if (!outOfCredits(error)) throw error;
      // Plus aucune clé ne répond : la demande suivante retente d'abord la principale, rechargée peut-être.
      exhaustedAt = null;
      if (!bothOut) options.onExhausted?.();
      bothOut = true;
      throw error;
    }
  }

  return {
    async complete(request: ModelRequest): Promise<Completion> {
      if (exhaustedAt !== null && clock() - exhaustedAt < RECHECK_MS) return viaSecondary(request);
      const started = clock();
      try {
        const completion = await primary.complete(request);
        exhaustedAt = null;
        bothOut = false;
        return completion;
      } catch (error) {
        if (!outOfCredits(error)) throw error;
        // Une alerte par épuisement : ni pendant RECHECK_MS, ni tant que les deux clés restent à sec.
        if (exhaustedAt === null && !bothOut) options.onSwitch?.();
        exhaustedAt = clock();
        const remaining = (request.budgetMs ?? DEADLINE_MS) - (clock() - started);
        if (remaining < MIN_ATTEMPT_MS) throw error;
        return viaSecondary({ ...request, budgetMs: remaining });
      }
    },
  };
}
