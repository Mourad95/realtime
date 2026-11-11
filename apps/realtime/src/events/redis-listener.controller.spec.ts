import { describe, it, expect, vi } from 'vitest';
import { EventsService, DomainEvent } from './events.service';
import { RedisListenerController } from './redis-listener.controller';
import { RejectionStats } from './rejection-stats.service';

function collect(svc: EventsService, userId: string): DomainEvent[] {
  const received: DomainEvent[] = [];
  svc.forUser(userId).subscribe((e) => received.push(e));
  return received;
}

describe('RedisListenerController', () => {
  it('déverse conversion.step dans le bus, avec userId extrait du payload', () => {
    const svc = new EventsService();
    const controller = new RedisListenerController(svc, new RejectionStats());
    const received = collect(svc, 'u1');

    controller.onConvertStep({ userId: 'u1', step: 4, appName: 'saxconvert' });

    expect(received).toEqual([{ userId: 'u1', name: 'convertStep', data: { step: 4, appName: 'saxconvert' } }]);
  });

  it('déverse subscription.changed dans le bus', () => {
    // Rien n'annonçait qu'un compte VENAIT de s'abonner : `credits.updated` ne
    // bouge que sur un achat one-shot ou une révocation. L'affichage « abonné »,
    // le déverrouillage des apps et la disparition du paywall attendaient un
    // rechargement de page.
    const svc = new EventsService();
    const controller = new RedisListenerController(svc, new RejectionStats());
    const received = collect(svc, 'u1');

    controller.onSubscriptionChanged({
      userId: 'u1',
      id: 'u1',
      subscriptions: [{ subscriptionId: 'sub_1', subscriptionStatus: 'active' }],
      at: 1757500000000,
    });

    expect(received).toEqual([
      {
        userId: 'u1',
        name: 'subscriptionChanged',
        data: {
          id: 'u1',
          subscriptions: [{ subscriptionId: 'sub_1', subscriptionStatus: 'active' }],
          at: 1757500000000,
        },
      },
    ]);
  });

  it('déverse premium.changed, publié depuis 2026 sans avoir jamais été relayé', () => {
    // `publishPremiumChanged` existe côté hub/api et son commentaire annonce la
    // dépendance : « le relais SSE doit forwarder ce canal ». Il ne le faisait
    // pas — l'événement mourait dans Redis, et le handler `premiumChanged` du
    // front n'était atteint que par le snapshot de connexion.
    const svc = new EventsService();
    const controller = new RedisListenerController(svc, new RejectionStats());
    const received = collect(svc, 'u1');

    controller.onPremiumChanged({ userId: 'u1', id: 'u1', premiumPianoGo: true });

    expect(received).toEqual([
      { userId: 'u1', name: 'premiumChanged', data: { id: 'u1', premiumPianoGo: true } },
    ]);
  });

  it('déverse credits.updated dans le bus, avec userId extrait du payload', () => {
    const svc = new EventsService();
    const controller = new RedisListenerController(svc, new RejectionStats());
    const received = collect(svc, 'u1');

    controller.onCreditsUpdated({ userId: 'u1', id: 'credits-1', credits: 42 });

    expect(received).toEqual([{ userId: 'u1', name: 'updateUserCredits', data: { id: 'credits-1', credits: 42 } }]);
  });

  // Export vidéo (spec 2026-11-11, §4.3) : le canal est déclaré dans le listener, dans l'union
  // `DomainEvent.name` et dans l'ACL Redis du compte `realtime` (hub/api).
  it('déverse video_export.progress, pour son seul destinataire', () => {
    const svc = new EventsService();
    const controller = new RedisListenerController(svc, new RejectionStats());
    const mine = collect(svc, 'u1');
    const others = collect(svc, 'u2');

    controller.onVideoExportProgress({ userId: 'u1', exportId: 'e1', status: 'rendering', progress: 40 });

    expect(mine).toEqual([
      { userId: 'u1', name: 'videoExportProgress', data: { exportId: 'e1', status: 'rendering', progress: 40 } },
    ]);
    expect(others).toEqual([]);
  });

  it('ignore un video_export.progress sans userId et le compte comme rejet', () => {
    const svc = new EventsService();
    const rejections = new RejectionStats();
    const controller = new RedisListenerController(svc, rejections);
    const received = collect(svc, 'u1');

    controller.onVideoExportProgress({ exportId: 'e1' });

    expect(received).toEqual([]);
    expect(rejections.snapshot()).toEqual({ 'video_export.progress': 1 });
  });

  // Les phases Modal (séparation, AMT) sont le seul signal RÉEL disponible
  // pendant la transcription — jusqu'ici elles s'arrêtaient à l'observabilité
  // de hub/api, sans jamais atteindre le navigateur, qui extrapolait donc une
  // durée estimée et plafonnait sa barre.
  it('déverse conversion.phase dans le bus, sous un nom distinct de convertStep', () => {
    const svc = new EventsService();
    const controller = new RedisListenerController(svc, new RejectionStats());
    const received = collect(svc, 'u1');

    controller.onConversionPhase({
      userId: 'u1',
      idConversion: 'c1',
      phase: 'amt',
      phaseState: 'started',
      appName: 'pianoconvert',
    });

    // Le nom doit rester `conversionPhase` : émettre sous `convertStep` ferait
    // écraser l'étape courante côté front, donc reculer la barre.
    expect(received).toEqual([
      {
        userId: 'u1',
        name: 'conversionPhase',
        data: {
          idConversion: 'c1',
          phase: 'amt',
          phaseState: 'started',
          appName: 'pianoconvert',
        },
      },
    ]);
  });

  it('ignore une phase malformée sans émettre ni jeter', () => {
    const svc = new EventsService();
    const controller = new RedisListenerController(svc, new RejectionStats());
    const emitSpy = vi.spyOn(svc, 'emit');

    expect(() => controller.onConversionPhase({ phase: 'amt' })).not.toThrow();
    expect(emitSpy).not.toHaveBeenCalled();
  });

  // Un message Redis illisible (userId absent, payload non-objet) ne doit
  // jamais atteindre le bus : la destructuration d'un payload `null`/non-objet
  // jetterait un TypeError, et un `userId` absent ou invalide pollueurait le
  // bus avec un événement fantôme sans destinataire cohérent. Il doit être
  // ignoré et journalisé, jamais propagé.
  //
  // On vérifie ici l'absence d'appel à `emit()` (via un espion), pas
  // l'absence de réception par un abonné : un abonné construit avec un
  // mauvais identifiant (ex. `forUser('undefined')`, la chaîne) ne verrait
  // jamais l'événement fantôme non plus, sans que ça prouve qu'aucun
  // événement n'a été émis — ce spy est la seule assertion qui échouerait
  // réellement si la validation défensive du contrôleur était retirée
  // (vérifié manuellement en retirant temporairement `assertValidPayload`).
  it.each([
    ['payload sans userId', { step: 1 }],
    ['payload null', null],
    ['payload non-objet', 'boom'],
    ['userId vide', { userId: '' }],
    ['userId non-string', { userId: 42 }],
  ])('ignore un message malformé sur conversion.step (%s) sans émettre ni jeter', (_label, payload) => {
    const svc = new EventsService();
    const controller = new RedisListenerController(svc, new RejectionStats());
    const emitSpy = vi.spyOn(svc, 'emit');

    expect(() => controller.onConvertStep(payload)).not.toThrow();
    expect(emitSpy).not.toHaveBeenCalled();
  });

  it('ignore un message malformé sur credits.updated sans émettre ni jeter', () => {
    const svc = new EventsService();
    const controller = new RedisListenerController(svc, new RejectionStats());
    const emitSpy = vi.spyOn(svc, 'emit');

    expect(() => controller.onCreditsUpdated({ id: 'credits-1', credits: 42 })).not.toThrow();
    expect(emitSpy).not.toHaveBeenCalled();
  });

  // Finding 4 (fix round 1) : un canal en échec systémique doit rester
  // détectable (compteur exposé par /health) sans noyer les logs.
  describe('compteur de rejets (RejectionStats)', () => {
    it('incrémente par canal, indépendamment des autres canaux et des messages valides', () => {
      const svc = new EventsService();
      const rejections = new RejectionStats();
      const controller = new RedisListenerController(svc, rejections);

      controller.onConvertStep({ step: 1 }); // rejeté : pas de userId
      controller.onConvertStep({ step: 2 }); // rejeté : pas de userId
      controller.onConvertStep({ userId: 'u1', step: 3 }); // valide, ne compte pas
      controller.onCreditsUpdated({ credits: 10 }); // rejeté : pas de userId, autre canal

      expect(rejections.snapshot()).toEqual({
        'conversion.step': 2,
        'credits.updated': 1,
      });
    });

    it('journalise le premier rejet d\'un canal en warn, les suivants en debug', () => {
      const svc = new EventsService();
      const controller = new RedisListenerController(svc, new RejectionStats());
      // Le logger est privé à la compilation TS seulement (pas de champ `#`
      // JS réellement privé) : on espionne l'instance réelle, seule façon
      // d'observer le niveau de log choisi sans changer la visibilité du
      // champ pour un simple besoin de test.
      const logger = (
        controller as unknown as {
          logger: { warn: (message: string) => void; debug: (message: string) => void };
        }
      ).logger;
      const warnSpy = vi.spyOn(logger, 'warn');
      const debugSpy = vi.spyOn(logger, 'debug');

      controller.onConvertStep({ step: 1 });
      controller.onConvertStep({ step: 2 });
      controller.onConvertStep({ step: 3 });

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(debugSpy).toHaveBeenCalledTimes(2);
    });
  });
});
