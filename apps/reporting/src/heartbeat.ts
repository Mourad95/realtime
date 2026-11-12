import { stat, writeFile } from 'node:fs/promises';

/** Sous /tmp : le compose monte un tmpfs dessus, le reste du système de fichiers est en lecture seule. */
export const DEFAULT_HEARTBEAT_FILE = '/tmp/ltm-reporting-heartbeat';

/**
 * Le fil bat au démarrage, après chaque fait traité, à la fin de chaque passage
 * (réussi ou non) et toutes les minutes pendant une attente, y compris un
 * Retry-After de Slack de plusieurs minutes. Seul un blocage sans retour sur une
 * opération (Mongo, Slack) reste muet : 5 min laissent une marge sur ce rythme.
 * Une panne durable qui lève à chaque passage garde le conteneur healthy ; elle
 * se lit dans l'alerte Slack `feed:error`, pas dans le HEALTHCHECK.
 */
export const HEARTBEAT_MAX_AGE_MS = 5 * 60_000;

export interface HeartbeatLog {
  warn(message: string): void;
}

export const heartbeatPath = (env: Record<string, string | undefined>): string => env.HEARTBEAT_FILE || DEFAULT_HEARTBEAT_FILE;

/**
 * Touche le fichier de battement. Ne rejette jamais : un battement manqué se
 * lit au HEALTHCHECK, il ne doit pas arrêter le fil.
 */
export async function touchHeartbeat(path: string, log: HeartbeatLog, now: Date = new Date()): Promise<void> {
  try {
    await writeFile(path, now.toISOString());
  } catch (error) {
    log.warn(`battement non écrit (${path}) : ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Âge du dernier battement, `null` s'il n'y en a jamais eu. */
export async function heartbeatAgeMs(path: string, nowMs: number = Date.now()): Promise<number | null> {
  try {
    return nowMs - (await stat(path)).mtimeMs;
  } catch {
    return null;
  }
}

/** Code de sortie du HEALTHCHECK : 0 si le dernier battement a moins de `maxAgeMs`, sinon 1. */
export async function checkHeartbeat(
  path: string,
  maxAgeMs: number = HEARTBEAT_MAX_AGE_MS,
  nowMs: number = Date.now(),
): Promise<0 | 1> {
  const age = await heartbeatAgeMs(path, nowMs);
  return age !== null && age <= maxAgeMs ? 0 : 1;
}
