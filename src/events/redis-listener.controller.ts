import { Controller, Logger } from '@nestjs/common';
import { EventPattern, Payload } from '@nestjs/microservices';
import { EventsService } from './events.service';

@Controller()
export class RedisListenerController {
  private readonly logger = new Logger(RedisListenerController.name);

  constructor(private readonly events: EventsService) {}

  @EventPattern('conversion.step')
  onConvertStep(@Payload() payload: unknown) {
    this.handle('conversion.step', 'convertStep', payload);
  }

  @EventPattern('credits.updated')
  onCreditsUpdated(@Payload() payload: unknown) {
    this.handle('credits.updated', 'updateUserCredits', payload);
  }

  // Payload venu du réseau : jamais fait confiance sans vérification. Un
  // message malformé (pas un objet, userId absent/vide) est journalisé et
  // ignoré — jamais propagé jusqu'au Subject partagé (voir l'invariant dans
  // events.service.ts). Sans ce garde-fou, un payload sans userId produirait
  // un événement fantôme adressé à `undefined`, livré à personne — ou pire,
  // à tout abonné dont le filtre comparerait `undefined === undefined`.
  private handle(channel: string, name: 'convertStep' | 'updateUserCredits', payload: unknown): void {
    try {
      const { userId, ...data } = this.assertValidPayload(payload);
      this.events.emit({ userId, name, data });
    } catch (err) {
      this.logger.warn(`Message ignoré sur le canal "${channel}": ${(err as Error).message}`);
    }
  }

  private assertValidPayload(payload: unknown): { userId: string } & Record<string, unknown> {
    if (typeof payload !== 'object' || payload === null) {
      throw new Error('payload absent ou non-objet');
    }

    const { userId } = payload as Record<string, unknown>;
    if (typeof userId !== 'string' || userId.length === 0) {
      throw new Error('champ userId manquant ou invalide');
    }

    return payload as { userId: string } & Record<string, unknown>;
  }
}
