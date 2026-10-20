import { describe, it, expect } from 'vitest';
import { config as rxjsConfig, firstValueFrom } from 'rxjs';
import { take } from 'rxjs/operators';
import { EventsService } from './events.service';

describe('EventsService', () => {
  it('ne délivre à un utilisateur que ses propres événements', async () => {
    const svc = new EventsService();
    const received = firstValueFrom(svc.forUser('u1').pipe(take(1)));

    svc.emit({ userId: 'u2', name: 'convertStep', data: { step: 1 } });
    svc.emit({ userId: 'u1', name: 'convertStep', data: { step: 4 } });

    expect(await received).toEqual({ userId: 'u1', name: 'convertStep', data: { step: 4 } });
  });

  // Symétrique du test précédent : sur ce bus partagé, une fuite exposerait
  // les événements d'un utilisateur à un autre — deux abonnés simultanés
  // doivent chacun ne recevoir que les leurs, et le flux du second doit
  // rester strictement vide tant qu'aucun événement ne lui est adressé.
  it('deux abonnés simultanés ne reçoivent chacun que leurs propres événements', () => {
    const svc = new EventsService();
    const receivedU1: Array<{ userId: string; name: string; data: Record<string, unknown> }> = [];
    const receivedU2: Array<{ userId: string; name: string; data: Record<string, unknown> }> = [];

    svc.forUser('u1').subscribe((e) => receivedU1.push(e));
    svc.forUser('u2').subscribe((e) => receivedU2.push(e));

    svc.emit({ userId: 'u1', name: 'convertStep', data: { step: 1 } });
    svc.emit({ userId: 'u1', name: 'convertStep', data: { step: 2 } });

    expect(receivedU1).toEqual([
      { userId: 'u1', name: 'convertStep', data: { step: 1 } },
      { userId: 'u1', name: 'convertStep', data: { step: 2 } },
    ]);
    expect(receivedU2).toEqual([]); // aucune fuite vers un utilisateur non concerné
  });

  it('survit à un abonné qui lève dans son handler', async () => {
    const svc = new EventsService();
    const received: Array<{ userId: string; name: string; data: Record<string, unknown> }> = [];

    // RxJS isole par conception les exceptions synchrones levées dans le
    // handler `next` d'un abonné (ConsumerObserver#next, Subscriber.js) :
    // elles n'interrompent jamais la diffusion aux autres abonnés du même
    // Subject — c'est justement l'invariant vérifié ici. Mais elles restent
    // signalées, de façon asynchrone, via `reportUnhandledError` (sinon une
    // vraie erreur applicative disparaîtrait en silence). On intercepte ce
    // signal via `rxjs.config.onUnhandledError` pour garder ce test
    // déterministe, sans rien changer au comportement observé.
    const previousHandler = rxjsConfig.onUnhandledError;
    const unhandled: unknown[] = [];
    rxjsConfig.onUnhandledError = (err) => unhandled.push(err);

    try {
      svc.forUser('u1').subscribe(() => {
        throw new Error('Boom');
      });
      svc.forUser('u1').subscribe((e) => received.push(e));

      svc.emit({ userId: 'u1', name: 'convertStep', data: { step: 1 } });
      svc.emit({ userId: 'u1', name: 'convertStep', data: { step: 2 } });

      // reportUnhandledError() planifie l'appel du handler via un vrai
      // setTimeout(0) : on laisse passer une macrotâche pour qu'il
      // s'exécute avant de restaurer la config ci-dessous, sinon il
      // s'exécuterait hors du try/finally et redeviendrait une exception
      // non interceptée du process.
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(received).toHaveLength(2); // le bus n'est pas mort : les deux emits sont arrivés
      expect(unhandled).toHaveLength(2); // l'exception de l'abonné fautif est bien remontée, isolée
    } finally {
      rxjsConfig.onUnhandledError = previousHandler;
    }
  });
});
