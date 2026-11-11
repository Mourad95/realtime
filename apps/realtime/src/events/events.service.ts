import { Injectable } from '@nestjs/common';
import { Observable, Subject } from 'rxjs';
import { filter } from 'rxjs/operators';

export interface DomainEvent {
  userId: string;
  // `conversionPhase` transporte la progression À L'INTÉRIEUR d'une étape
  // (phases Modal : séparation, AMT). Distinct de `convertStep`, qui nomme
  // l'étape elle-même : le front écrase l'étape courante à chaque réception,
  // une phase publiée sur ce canal ferait donc reculer la barre.
  //
  // `subscriptionChanged` porte le miroir d'abonnement après toute écriture
  // (souscription, plan, pause, reprise, annulation, cadeau, licence, MuseHub).
  // `premiumChanged` porte le seul booléen premium PianoGo.
  // `videoExportProgress` porte l'avancement d'un export vidéo (canal `video_export.progress`).
  name:
    | 'convertStep'
    | 'updateUserCredits'
    | 'conversionPhase'
    | 'subscriptionChanged'
    | 'premiumChanged'
    | 'videoExportProgress';
  data: Record<string, unknown>;
}

@Injectable()
export class EventsService {
  private readonly subject = new Subject<DomainEvent>();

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
