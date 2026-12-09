/** Une écriture qui bute sur un index unique (E11000) : une autre écriture, souvent d'une autre instance, est passée avant. */
export const isDuplicateKey = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === 11000;

/** Le texte d'une panne pour le journal, quelle que soit la valeur levée. */
export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
