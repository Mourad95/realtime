import { describe, it, expect, vi } from 'vitest';
import { EventsService, DomainEvent } from './events.service';
import { RedisListenerController } from './redis-listener.controller';

function collect(svc: EventsService, userId: string): DomainEvent[] {
  const received: DomainEvent[] = [];
  svc.forUser(userId).subscribe((e) => received.push(e));
  return received;
}

describe('RedisListenerController', () => {
  it('déverse conversion.step dans le bus, avec userId extrait du payload', () => {
    const svc = new EventsService();
    const controller = new RedisListenerController(svc);
    const received = collect(svc, 'u1');

    controller.onConvertStep({ userId: 'u1', step: 4, appName: 'saxconvert' });

    expect(received).toEqual([{ userId: 'u1', name: 'convertStep', data: { step: 4, appName: 'saxconvert' } }]);
  });

  it('déverse credits.updated dans le bus, avec userId extrait du payload', () => {
    const svc = new EventsService();
    const controller = new RedisListenerController(svc);
    const received = collect(svc, 'u1');

    controller.onCreditsUpdated({ userId: 'u1', id: 'credits-1', credits: 42 });

    expect(received).toEqual([{ userId: 'u1', name: 'updateUserCredits', data: { id: 'credits-1', credits: 42 } }]);
  });

  // Un message Redis illisible (userId absent, payload non-objet) ne doit
  // jamais produire d'événement fantôme adressé à `undefined` : ni délivré à
  // personne par erreur, ni comparé `undefined === undefined` par le filtre
  // d'un abonné dont l'appel à forUser() serait mal formé. Il doit être
  // ignoré et journalisé, jamais propagé au bus.
  it.each([
    ['payload sans userId', { step: 1 }],
    ['payload null', null],
    ['payload non-objet', 'boom'],
    ['userId vide', { userId: '' }],
    ['userId non-string', { userId: 42 }],
  ])('ignore un message malformé sur conversion.step (%s) sans émettre ni jeter', (_label, payload) => {
    const svc = new EventsService();
    const controller = new RedisListenerController(svc);
    const received = collect(svc, 'undefined');

    expect(() => controller.onConvertStep(payload)).not.toThrow();
    expect(received).toHaveLength(0);
  });

  it('ignore un message malformé sur credits.updated sans émettre ni jeter', () => {
    const svc = new EventsService();
    const controller = new RedisListenerController(svc);
    const emitSpy = vi.spyOn(svc, 'emit');

    expect(() => controller.onCreditsUpdated({ id: 'credits-1', credits: 42 })).not.toThrow();
    expect(emitSpy).not.toHaveBeenCalled();
  });
});
