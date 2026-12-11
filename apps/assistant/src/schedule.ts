export interface PassLogger {
  log(text: string): void;
  error(text: string): void;
}

/**
 * Un passage tout de suite puis à chaque intervalle, un seul à la fois : un passage encore en cours à l'échéance
 * suivante n'en lance pas un second. Le passage trace lui-même ses pannes. L'arrêt rendu attend le passage en cours,
 * pour que le client Mongo ne se ferme pas sous lui.
 */
export function scheduleEvery(pass: () => Promise<void>, everyMs: number): () => Promise<void> {
  let current: Promise<void> | undefined;
  const start = (): void => {
    current ??= pass().finally(() => (current = undefined));
  };
  start();
  const timer = setInterval(start, everyMs);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await current;
  };
}
