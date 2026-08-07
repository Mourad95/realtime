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
  private resumeAttemptsCount = 0;

  /**
   * Une connexion est arrivée avec un en-tête `Last-Event-ID`.
   *
   * Ce service ne fait RIEN de cet en-tête — il n'y a pas de reprise, c'est
   * une décision assumée (voir `SSE_EVENT_ID`, events.controller.ts). Ce
   * compteur existe pour la rendre VÉRIFIABLE après déploiement : sans lui,
   * « les navigateurs ont-ils cessé d'envoyer l'en-tête ? » ne se répond qu'à
   * la main, au curl, sur un client à la fois.
   *
   * Critère de lecture en production : doit tendre vers ~0 une fois que tous
   * les onglets ouverts avant le déploiement ont reconnecté au moins une
   * fois. S'il reste élevé, soit un intermédiaire réinjecte l'en-tête, soit un
   * moteur n'applique pas la remise à zéro de la *last event ID string* sur un
   * `id` vide. Aucun autre signal ne le dirait.
   *
   * Logé ici plutôt que dans un service dédié : c'est le même sujet — l'état
   * du canal SSE — et une 5ᵉ dépendance ferait passer `HealthController`
   * au-dessus du plafond de paramètres du projet, pour une sonde d'une seule
   * ligne.
   */
  resumeAttempted(): void {
    this.resumeAttemptsCount += 1;
  }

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

  snapshot(): { opened: number; active: number; resumeAttempts: number } {
    return {
      opened: this.openedCount,
      active: this.activeCount,
      resumeAttempts: this.resumeAttemptsCount,
    };
  }
}
