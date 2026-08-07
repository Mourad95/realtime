import { Injectable } from '@nestjs/common';

/**
 * Compte les flux SSE ouverts (cumul) et actifs (jauge).
 *
 * C'est la métrique n°1 qui manquait à `/health` : un service peut être
 * « connecté à Redis » et n'avoir plus aucun client, ce qui est indiscernable
 * d'un service sain sans ce compteur. Le pendant du dénominateur fourni par
 * `SnapshotStats`.
 *
 * `opened` et `active` sont maintenus INDÉPENDAMMENT, et c'est le point : une
 * jauge dérivée (`opened - closed`) serait vraie par construction et ne
 * pourrait jamais révéler une fuite de désabonnement. Ici, si `active` dérive,
 * c'est visible.
 *
 * ⚠️ Compteurs par cycle de vie de process, comme `RejectionStats` et
 * `SnapshotStats` — sondes de diagnostic, pas métriques.
 */
@Injectable()
export class SseStreamStats {
  private openedCount = 0;
  private activeCount = 0;

  opened(): void {
    this.openedCount += 1;
    this.activeCount += 1;
  }

  closed(): void {
    // Plancher à 0 : un `closed()` sans `opened()` correspondant serait un
    // défaut de câblage, et une jauge négative le rendrait plus difficile à
    // lire, pas plus facile.
    this.activeCount = Math.max(0, this.activeCount - 1);
  }

  snapshot(): { opened: number; active: number } {
    return { opened: this.openedCount, active: this.activeCount };
  }
}
