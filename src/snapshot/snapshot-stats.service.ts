import { Injectable } from '@nestjs/common';

/**
 * Compte les appels au snapshot, réussis et échoués (par cause).
 *
 * `SnapshotClient` journalise déjà chaque échec en `warn` — le signal qui
 * manquait n'était pas l'alerte, c'était le DÉNOMINATEUR. Sans lui, « 10
 * échecs sur 24 h » ne se distingue pas d'une panne franche : mesuré en
 * production le 2026-08-06, c'était 10 échecs pour 759 ouvertures de flux
 * réussies, soit 1,3 %.
 *
 * Service séparé, sur le modèle exact de `RejectionStats` : écrit par
 * `SnapshotClient`, lu par `HealthController`. Un contrôleur ne peut pas être
 * injecté comme dépendance d'un autre contrôleur sous NestJS, et le lister à
 * la fois dans `controllers` et `providers` créerait deux instances distinctes
 * — donc deux compteurs qui divergent en silence.
 *
 * ⚠️ Compteurs par CYCLE DE VIE DE PROCESS : remis à zéro à chaque
 * redéploiement. Ce sont des sondes de diagnostic, pas des métriques.
 */
@Injectable()
export class SnapshotStats {
  private ok = 0;
  private readonly failedByCause = new Map<string, number>();

  recordSuccess(): void {
    this.ok += 1;
  }

  /**
   * `cause` est volontairement une chaîne libre plutôt qu'une union : elle
   * porte le statut HTTP réel (`http_429`, `http_401`…), qu'on ne veut pas
   * avoir à énumérer. L'espace de clés reste borné en pratique par ce que
   * l'endpoint peut rendre — 401 (secret divergent), 429 (rate-limit userId),
   * 5xx — plus les quatre causes locales.
   */
  recordFailure(cause: string): void {
    this.failedByCause.set(cause, (this.failedByCause.get(cause) ?? 0) + 1);
  }

  snapshot(): { ok: number; failed: Readonly<Record<string, number>> } {
    return { ok: this.ok, failed: Object.fromEntries(this.failedByCause) };
  }
}
