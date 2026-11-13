import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import {
  SessionClaims,
  SessionVerdict,
  parseCutoff,
  revokedSessionKey,
  sessionIdToCheck,
  sessionsCutoffKey,
  verdictFromMarkers,
  verdictWithoutMarkers,
} from './web-session';

/** Ce que le contrôle lit de Redis : deux `GET`, seule commande que l'ACL `realtime` lui ouvre. */
export interface MarkerReader {
  get(key: string): Promise<string | null>;
  disconnect(): void;
}

/**
 * Juge la session web à l'ouverture d'un flux. Sans lecteur (`buildApp({
 * connectRedis: false })`, réservé aux tests HTTP), seul le plafond s'applique :
 * aucun marqueur n'est lisible sans Redis.
 */
@Injectable()
export class WebSessionGate implements OnApplicationShutdown {
  private reader: MarkerReader | null = null;

  attach(reader: MarkerReader): void {
    this.reader = reader;
  }

  /** Lève si Redis ne répond pas : la session n'est pas jugée. */
  async judge(claims: SessionClaims, nowMs: number): Promise<SessionVerdict> {
    const early = verdictWithoutMarkers(claims, nowMs);
    if (early !== null) return early;
    const reader = this.reader;
    if (reader === null) return 'valid';
    const sid = sessionIdToCheck(claims);
    const [revoked, cutoff] = await Promise.all([
      sid === null ? null : reader.get(revokedSessionKey(sid)),
      reader.get(sessionsCutoffKey(String(claims.userId))),
    ]);
    return verdictFromMarkers(claims, { revoked: revoked !== null, cutoffMs: parseCutoff(cutoff) });
  }

  onApplicationShutdown(): void {
    this.reader?.disconnect();
    this.reader = null;
  }
}
