import { Injectable } from '@nestjs/common';

/**
 * Compte les messages Redis rejetés (payload malformé), par canal. Service
 * séparé de `RedisListenerController` (qui écrit) et injecté aussi par
 * `HealthController` (qui lit, voir app.module.ts) : un contrôleur ne peut
 * pas être injecté comme dépendance d'un autre contrôleur dans NestJS — le
 * lister dans `controllers` *et* `providers` du même module créerait deux
 * instances distinctes (deux Maps distinctes), pas un état partagé (vérifié
 * empiriquement : NestJS lève `UnknownDependenciesException` si on tente
 * l'injection directe controller → controller).
 */
@Injectable()
export class RejectionStats {
  private readonly rejectedByChannel = new Map<string, number>();

  /** Enregistre un rejet sur `channel` et retourne le nouveau total pour ce canal. */
  record(channel: string): number {
    const count = (this.rejectedByChannel.get(channel) ?? 0) + 1;
    this.rejectedByChannel.set(channel, count);
    return count;
  }

  snapshot(): Readonly<Record<string, number>> {
    return Object.fromEntries(this.rejectedByChannel);
  }
}
