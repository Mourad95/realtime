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
