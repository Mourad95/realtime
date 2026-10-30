/**
 * Validation de `purchaseDecisions` (ADR-0041), relayé par le snapshot SSE.
 * À part de `snapshot.client.ts` : le contrat a deux niveaux (plan, période ;
 * app en plus pour un Solo) et ses cas se testent sans passer par `fetch`.
 */

/** Un verdict par période (`month`, `half_year`, `year`) ; les Solo, un jeu par app. */
export interface SnapshotPurchaseDecisions {
  solo: Record<string, Record<string, SnapshotPurchaseVerdict>>;
  [plan: string]: Record<string, SnapshotPurchaseVerdict | Record<string, SnapshotPurchaseVerdict>>;
}

export interface SnapshotPurchaseVerdict {
  allowed: boolean;
  /** Enum ouverte : seul le type est vérifié. */
  code?: string;
  provider?: string;
  manageUrl?: string | null;
  billedElsewhere?: { provider: string; manageUrl: string | null }[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

function isManageUrl(value: unknown): boolean {
  return value === undefined || value === null || typeof value === 'string';
}

function isBilledElsewhere(value: unknown): boolean {
  if (value === undefined) return true;
  return (
    Array.isArray(value) &&
    value.every((entry) => isRecord(entry) && typeof entry.provider === 'string' && isManageUrl(entry.manageUrl))
  );
}

/** Un refus porte toujours son code : le front choisit son texte dessus. */
function isPurchaseVerdict(value: unknown): value is SnapshotPurchaseVerdict {
  if (!isRecord(value) || typeof value.allowed !== 'boolean') return false;
  if (!value.allowed && typeof value.code !== 'string') return false;
  return isOptionalString(value.provider) && isManageUrl(value.manageUrl) && isBilledElsewhere(value.billedElsewhere);
}

function isVerdictByInterval(value: unknown): boolean {
  return isRecord(value) && Object.values(value).every(isPurchaseVerdict);
}

/**
 * Validé en bloc, comme les autres décisions : un verdict à moitié relayé
 * ferait afficher une offre que hub/api refuse. Les plans restent une enum
 * ouverte ; seul `solo` a un niveau de plus, l'app.
 */
export function isPurchaseDecisions(value: unknown): value is SnapshotPurchaseDecisions {
  if (!isRecord(value) || !isRecord(value.solo)) return false;
  return Object.entries(value).every(([plan, verdicts]) =>
    plan === 'solo' ? Object.values(verdicts as object).every(isVerdictByInterval) : isVerdictByInterval(verdicts),
  );
}
