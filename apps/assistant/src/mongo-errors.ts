/** Une écriture qui bute sur un index unique (E11000) : une autre écriture, souvent d'une autre instance, est passée avant. */
export const isDuplicateKey = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === 11000;
