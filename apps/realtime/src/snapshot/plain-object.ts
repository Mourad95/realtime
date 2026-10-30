/** Un objet littéral au sens JSON : ni `null`, ni tableau. Partagé par toutes les validations du snapshot. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
