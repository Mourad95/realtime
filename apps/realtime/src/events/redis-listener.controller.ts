import { Controller, Logger } from '@nestjs/common';
import { EventPattern, Payload } from '@nestjs/microservices';
import { EventsService } from './events.service';
import { RejectionStats } from './rejection-stats.service';

@Controller()
export class RedisListenerController {
  private readonly logger = new Logger(RedisListenerController.name);

  constructor(
    private readonly events: EventsService,
    private readonly rejections: RejectionStats,
  ) {}

  @EventPattern('conversion.step')
  onConvertStep(@Payload() payload: unknown) {
    this.handle('conversion.step', 'convertStep', payload);
  }

  @EventPattern('credits.updated')
  onCreditsUpdated(@Payload() payload: unknown) {
    this.handle('credits.updated', 'updateUserCredits', payload);
  }

  // Progression À L'INTÉRIEUR d'une étape (phases Modal : séparation, AMT).
  //
  // Canal distinct de `conversion.step`, et non un champ de plus sur ce
  // dernier : côté front le reducer écrase l'étape courante
  // (`state.activeStep = action.payload`), si bien que transporter une phase
  // sur ce canal obligerait à republier une étape — et un jalon arrivant après
  // `midiToxml` ferait reculer la barre de 74 % à 22 %.
  @EventPattern('conversion.phase')
  onConversionPhase(@Payload() payload: unknown) {
    this.handle('conversion.phase', 'conversionPhase', payload);
  }

  // Miroir d'abonnement après toute écriture. Rien n'annonçait jusqu'ici qu'un
  // compte VENAIT de s'abonner : `credits.updated` ne bouge que sur un achat
  // one-shot ou une révocation, et l'affichage « abonné » attendait un
  // rechargement de page.
  @EventPattern('subscription.changed')
  onSubscriptionChanged(@Payload() payload: unknown) {
    this.handle('subscription.changed', 'subscriptionChanged', payload);
  }

  // Bascule du booléen premium PianoGo. `hub/api` le publie depuis 2026 et son
  // commentaire annonce la dépendance — « le relais SSE doit forwarder ce
  // canal » — mais aucun `@EventPattern` ne le déclarait : l'événement mourait
  // dans Redis, et le handler du front n'était atteint que par le snapshot.
  @EventPattern('premium.changed')
  onPremiumChanged(@Payload() payload: unknown) {
    this.handle('premium.changed', 'premiumChanged', payload);
  }

  // Progression d'un export vidéo « falling notes » (rendu Modal, lot C de la spec
  // `2026-11-11-export-video-falling-notes.md` §4.3). `hub/api` le publie à chaque rappel de
  // Modal ; le front retombe sur `GET /api/video-exports/:id` toutes les 3 s si le relais
  // est muet. Le compte `realtime` du Redis HUB doit avoir ce canal dans son ACL
  // (`hub/api/scripts/redis-acl/rules.conf`).
  @EventPattern('video_export.progress')
  onVideoExportProgress(@Payload() payload: unknown) {
    this.handle('video_export.progress', 'videoExportProgress', payload);
  }

  // Payload venu du réseau : jamais fait confiance sans vérification. Un
  // message malformé (pas un objet, userId absent/vide) est journalisé et
  // ignoré — jamais propagé jusqu'au Subject partagé (voir l'invariant dans
  // events.service.ts). Sans ce garde-fou : un payload non-objet (`null`,
  // une chaîne) ferait jeter la destructuration (`TypeError`) au premier
  // abonné du canal ; un payload sans userId produirait un événement fantôme
  // (`{ userId: undefined, ... }`) qui pollue le bus partagé par toutes les
  // connexions sans jamais être délivré à personne (`forUser(userId: string)`
  // exclut `undefined` dès la signature).
  private handle(
    channel: string,
    name:
      | 'convertStep'
      | 'updateUserCredits'
      | 'conversionPhase'
      | 'subscriptionChanged'
      | 'premiumChanged'
      | 'videoExportProgress',
    payload: unknown,
  ): void {
    try {
      const { userId, ...data } = this.assertValidPayload(payload);
      this.events.emit({ userId, name, data });
    } catch (err) {
      const count = this.rejections.record(channel);

      const message = `Message ignoré sur le canal "${channel}" (rejet n°${count}): ${(err as Error).message}`;
      // Le premier rejet sur un canal est journalisé en `warn`, avec le
      // détail complet, pour rester visible sans configuration particulière.
      // Les suivants passent en `debug` pour ne pas noyer les logs en cas
      // d'incompatibilité systémique (N messages/s) — RejectionStats (exposé
      // par /health, voir app.module.ts) reste la source de vérité sur
      // l'ampleur réelle, sans dépendre du niveau de log configuré.
      if (count === 1) {
        this.logger.warn(message);
      } else {
        this.logger.debug(message);
      }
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
