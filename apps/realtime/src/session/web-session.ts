// Session web du HUB (wiki ADR-0047) : ce flux SSE applique les règles de
// hub/api, reprises à la lettre de `services/identity/webSession.ts`
// § `checkWebSession` (plafond, `sid`) et de
// `services/identity/sessionRevocation.ts` § `isTokenRevoked` (coupure du
// compte). hub/api juge en base ; ici, on lit les marqueurs Redis que hub/api
// pose à chaque révocation (`services/identity/adapters/webSessionPorts.ts`
// § `markWebSessionRevoked`, § `markSessionsCutoff`).

export const WEB_SESSION_MAX_AGE_MS = 30 * 24 * 3600 * 1000;

export interface SessionClaims {
  userId: string;
  /** Absente sur un jeton web ; posée sur un jeton support, desktop ou mobile. */
  aud?: unknown;
  /** Authentification, en millisecondes. */
  authAt?: unknown;
  /** Émission, en secondes (JWT). */
  iat?: unknown;
  sid?: unknown;
}

export interface SessionMarkers {
  revoked: boolean;
  /** `sessionsValidAfter` du compte, en millisecondes. */
  cutoffMs: number | null;
}

export type SessionVerdict = 'valid' | 'expired' | 'revoked';

const isTime = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;

export function revokedSessionKey(sid: string): string {
  return `web-session:revoked:${sid}`;
}

export function sessionsCutoffKey(userId: string): string {
  return `web-session:valid-after:${userId}`;
}

/** L'heure de la connexion : `authAt` (ms), sinon `iat` (s) d'un jeton plus ancien. */
export function authenticatedAtMs(claims: SessionClaims): number | null {
  if (isTime(claims.authAt)) return claims.authAt;
  if (isTime(claims.iat)) return claims.iat * 1000;
  return null;
}

const isWebToken = (claims: SessionClaims): boolean => claims.aud === undefined;

/**
 * Le verdict qui se passe de Redis : plafond dépassé, `sid` illisible. Le
 * plafond ne se lit pas dans `exp` : un jeton émis avant les sessions en base
 * porte l'`exp` de `JWT_EXPIRES_IN` (365 jours).
 */
export function verdictWithoutMarkers(claims: SessionClaims, nowMs: number): SessionVerdict | null {
  if (!isWebToken(claims)) return null;
  const authAt = authenticatedAtMs(claims);
  if (authAt === null || nowMs >= authAt + WEB_SESSION_MAX_AGE_MS) return 'expired';
  if (claims.sid !== undefined && (typeof claims.sid !== 'string' || claims.sid === '')) return 'revoked';
  return null;
}

/** La session à chercher parmi les révoquées ; null pour un jeton sans `sid` ou non web. */
export function sessionIdToCheck(claims: SessionClaims): string | null {
  return isWebToken(claims) && typeof claims.sid === 'string' && claims.sid !== '' ? claims.sid : null;
}

/** La coupure vaut pour tout jeton, web, support ou desktop, comme dans hub/api. */
function isCutOff(claims: SessionClaims, cutoffMs: number | null): boolean {
  if (!isTime(cutoffMs)) return false;
  if (isTime(claims.authAt)) return claims.authAt <= cutoffMs;
  if (isTime(claims.iat)) return claims.iat * 1000 <= cutoffMs;
  return true;
}

export function verdictFromMarkers(claims: SessionClaims, markers: SessionMarkers): SessionVerdict {
  return markers.revoked || isCutOff(claims, markers.cutoffMs) ? 'revoked' : 'valid';
}

/** hub/api sérialise en JSON (`redisHelper`) : la coupure arrive en chaîne d'un nombre. */
export function parseCutoff(raw: string | null): number | null {
  if (raw === null) return null;
  const value = Number(raw);
  return isTime(value) ? value : null;
}
