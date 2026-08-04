import { Injectable } from '@nestjs/common';
import { Observable, Subject } from 'rxjs';
import { filter } from 'rxjs/operators';

export interface DomainEvent {
  userId: string;
  name: 'convertStep' | 'updateUserCredits';
  data: Record<string, unknown>;
}

@Injectable()
export class EventsService {
  private readonly subject = new Subject<DomainEvent>();

  // Observable public : le flux complet, non filtré par utilisateur. Exposé
  // pour un usage futur (ex. diagnostics) sans jamais exposer le Subject
  // lui-même (voir l'invariant sur emit()/forUser() ci-dessous).
  readonly stream$: Observable<DomainEvent> = this.subject.asObservable();

  // ⚠️ Invariant : ne JAMAIS appeler subject.error() ni subject.complete().
  // Subject.next() teste `if (!this._closed)` avant de délivrer : un Subject
  // fermé devient muet pour TOUS les abonnés, définitivement et sans rien
  // lever. Ce bus est partagé par toutes les connexions du service — une
  // seule erreur propagée jusqu'ici couperait le temps réel de tout le monde
  // jusqu'au redémarrage, en silence. `emit()` ne fait donc que `next()`.
  emit(event: DomainEvent): void {
    this.subject.next(event);
  }

  // Subject chaud : un abonné ne reçoit que ce qui est émis après sa
  // souscription. C'est voulu — le rattrapage passe par le snapshot, pas par
  // un replay. Le Subject n'est jamais exposé directement : seul
  // `asObservable()` sort d'ici, pour qu'aucun consommateur ne puisse
  // appeler error()/complete() dessus.
  forUser(userId: string): Observable<DomainEvent> {
    return this.subject.asObservable().pipe(filter((e) => e.userId === userId));
  }
}
