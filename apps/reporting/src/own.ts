/**
 * Tables indexées par une chaîne venue d'un fait, de Stripe ou d'un store. Une clé héritée
 * d'`Object.prototype` (`constructor`, `toString`, `__proto__`) n'est pas une entrée : lue
 * directement, elle rend une fonction ou le prototype au lieu de `undefined`.
 */

/** La valeur propre de `table` pour `key`, sinon `undefined`. */
export function own<T>(table: Readonly<Partial<Record<string, T>>>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

/**
 * Pose `value` comme propriété propre de `table` et la rend. `defineProperty`, car une affectation
 * à `__proto__` changerait le prototype (ou serait ignorée) au lieu de poser la clé.
 */
export function setOwn<T>(table: Record<string, T>, key: string, value: T): T {
  Object.defineProperty(table, key, { value, enumerable: true, writable: true, configurable: true });
  return value;
}
